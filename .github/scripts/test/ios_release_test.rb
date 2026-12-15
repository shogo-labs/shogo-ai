#!/usr/bin/env ruby
# Unit tests for the iOS release scripts (SHO-282).
#
#   ruby .github/scripts/test/ios_release_test.rb
#
# They cover the part that was silently wrong: the identity the pipeline polls
# App Store Connect for, and what it reports when that identity is missing.

require "minitest/autorun"
require "fileutils"
require "yaml"
require "open3"
require "tmpdir"

require_relative "../lib/app-store-connect"
require_relative "../lib/ios-app"

SCRIPTS = File.expand_path("..", __dir__)
REPO = File.expand_path("../..", SCRIPTS)

class FakeClient
  attr_reader :paths

  def initialize(&responder)
    @responder = responder
    @paths = []
  end

  def get(path)
    @paths << path
    @responder.call(path)
  end
end

def app_payload(id: "111", bundle_id: "ai.shogo.app", name: "shogo")
  {
    "data" => [
      { "id" => id, "type" => "apps", "attributes" => { "name" => name, "bundleId" => bundle_id } },
    ],
  }
end

def builds_payload(versions)
  {
    "data" => versions.map do |attributes|
      { "id" => "b#{attributes['version']}", "type" => "builds", "attributes" => attributes }
    end,
  }
end

class IpaIdentityTest < Minitest::Test
  PLIST = <<~XML
    <?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0">
    <dict>
      <key>CFBundleIdentifier</key><string>ai.shogo.app</string>
      <key>CFBundleVersion</key><string>983</string>
      <key>CFBundleShortVersionString</key><string>2.4.9</string>
      <key>UILaunchStoryboardName</key><string>LaunchScreen</string>
      <key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
      <key>NSCameraUsageDescription</key><string>Take photos</string>
      <key>LSRequiresIPhoneOS</key><true/>
    </dict>
    </plist>
  XML

  def test_reads_the_build_identity_from_the_plist
    info = IosApp.parse_info_plist(PLIST)

    assert_equal "ai.shogo.app", info.bundle_id
    assert_equal "983", info.build_number
    assert_equal "2.4.9", info.short_version
  end

  def test_the_ipa_build_number_wins_over_the_workflow_guess
    info = IosApp::Info.new("ai.shogo.app", "983", "2.4.9")

    release = IosApp.release(info, expected_build_number: "982")

    assert_equal "983", release.build_number
    assert release.mismatch?
  end

  def test_no_mismatch_when_the_workflow_guess_matches_the_ipa
    info = IosApp::Info.new("ai.shogo.app", "982", "2.4.9")

    release = IosApp.release(info, expected_build_number: "982")

    refute release.mismatch?
  end

  def test_falls_back_to_the_expected_build_when_no_ipa_is_available
    release = IosApp.release(nil, expected_build_number: "982")

    assert_equal "982", release.build_number
    assert_equal "ai.shogo.app", release.bundle_id
    assert_nil release.short_version
  end
end

class AppResolutionTest < Minitest::Test
  def test_resolves_the_app_by_bundle_id
    client = FakeClient.new do |path|
      if path.start_with?("/v1/apps?")
        app_payload(id: "111")
      elsif path == "/v1/apps/111"
        { "data" => { "id" => "111", "attributes" => { "name" => "shogo", "bundleId" => "ai.shogo.app" } } }
      else
        raise "unexpected #{path}"
      end
    end

    app, warnings = resolve_app_for_bundle(client, "ai.shogo.app", "111")

    assert_equal "111", app.id
    assert_equal "ai.shogo.app", app.bundle_id
    assert_empty warnings
  end

  def test_reports_a_stale_asc_app_id_and_uses_the_app_that_owns_the_bundle
    client = FakeClient.new do |path|
      if path.start_with?("/v1/apps?")
        app_payload(id: "222")
      elsif path == "/v1/apps/999"
        { "data" => { "id" => "999", "attributes" => { "name" => "shogo mac", "bundleId" => "ai.shogo.mac" } } }
      else
        raise "unexpected #{path}"
      end
    end

    app, warnings = resolve_app_for_bundle(client, "ai.shogo.app", "999")

    assert_equal "222", app.id
    assert_equal 1, warnings.length
    assert_includes warnings.first, "ASC_APP_ID is 999"
    assert_includes warnings.first, "shogo mac (ai.shogo.mac, id 999)"
  end

  def test_fails_loudly_when_no_app_has_the_bundle_id
    client = FakeClient.new do |path|
      if path.start_with?("/v1/apps?")
        { "data" => [] }
      elsif path == "/v1/apps/999"
        { "data" => { "id" => "999", "attributes" => { "name" => "other", "bundleId" => "com.other" } } }
      else
        raise "unexpected #{path}"
      end
    end

    error = assert_raises(ReleaseConfigError) do
      resolve_app_for_bundle(client, "ai.shogo.app", "999")
    end
    assert_includes error.message, "No App Store Connect app record has bundle id ai.shogo.app"
    assert_includes error.message, "other (com.other, id 999)"
  end
end

class DistributeScriptTest < Minitest::Test
  # End to end: a real .ipa, a stub App Store Connect, and a workflow that
  # guessed the wrong build number. The IPA must win and both external groups
  # must end up assigned through POST /v1/builds/{id}/relationships/betaGroups
  # — the endpoint Apple still serves. The old
  # POST /v1/betaGroups/{id}/relationships/builds answers 404 for a VALID build
  # (SHO-733), and the harness raises on any request it does not know, so a
  # regression to the old endpoint fails this test.
  def test_assigns_the_ipas_build_to_the_configured_groups
    skip "needs plutil (macOS runner)" unless system("command -v plutil > /dev/null 2>&1")

    Dir.mktmpdir("distribute-e2e") do |dir|
      ipa = write_ipa(dir)

      summary = File.join(dir, "summary.md")
      File.write(summary, "")
      harness = File.join(dir, "harness.rb")
      File.write(harness, distribute_harness(ipa, summary))

      output, error_output, run = Open3.capture3(ENV.to_h, "ruby", harness)
      assert run.success?, "script failed:\n#{output}\n#{error_output}"

      assert_includes output, "CFBundleVersion:             983"
      assert_includes output, "The IPA's CFBundleVersion is 983 but the workflow expected 982"
      assert_includes output, "Assigned build 983 to TestFlight group group-a (External)."
      assert_includes output, "Assigned build 983 to TestFlight group group-b (External)."
      assert_includes output,
                      "WRITES=/v1/builds/build-983/relationships/betaGroups|group-a," \
                      "/v1/builds/build-983/relationships/betaGroups|group-b"
      assert_includes File.read(summary), "**Build (from the IPA):** `983`"
    end
  end

  # TestFlight adds every processed build to the team's internal groups by
  # itself (isInternalGroup: true, hasAccessToAllBuilds: true — build 1030 was
  # already IN_BETA_TESTING in the internal group when the release failed).
  # The group is read and skipped: no POST is made for it.
  def test_an_internal_group_is_skipped_without_a_post
    skip "needs plutil (macOS runner)" unless system("command -v plutil > /dev/null 2>&1")

    Dir.mktmpdir("distribute-e2e") do |dir|
      ipa = write_ipa(dir)

      summary = File.join(dir, "summary.md")
      File.write(summary, "")
      harness = File.join(dir, "harness.rb")
      File.write(harness, distribute_harness(ipa, summary, internal_groups: ["group-a"]))

      output, error_output, run = Open3.capture3(ENV.to_h, "ruby", harness)
      assert run.success?, "script failed:\n#{output}\n#{error_output}"

      assert_includes output,
                      "TestFlight group group-a (Internal) is an internal group; build 983 is added to it automatically."
      assert_includes output, "Assigned build 983 to TestFlight group group-b (External)."
      assert_includes output, "WRITES=/v1/builds/build-983/relationships/betaGroups|group-b"
    end
  end

  # A 409 from POST /v1/builds/{id}/relationships/betaGroups means the build is
  # already in that external group — success, not a failed release.
  def test_a_group_the_build_is_already_in_is_not_a_failure
    skip "needs plutil (macOS runner)" unless system("command -v plutil > /dev/null 2>&1")

    Dir.mktmpdir("distribute-e2e") do |dir|
      ipa = write_ipa(dir)

      summary = File.join(dir, "summary.md")
      File.write(summary, "")
      harness = File.join(dir, "harness.rb")
      File.write(harness, distribute_harness(ipa, summary, already_assigned: ["group-b"]))

      output, error_output, run = Open3.capture3(ENV.to_h, "ruby", harness)
      assert run.success?, "script failed:\n#{output}\n#{error_output}"

      assert_includes output, "Assigned build 983 to TestFlight group group-a (External)."
      assert_includes output, "Build 983 is already assigned to TestFlight group group-b (External)."
    end
  end

  # --dry-run reads the app, the build and each group (GET only) and posts
  # nothing, so the group decisions can be checked against the live account.
  def test_dry_run_reads_groups_and_never_writes
    skip "needs plutil (macOS runner)" unless system("command -v plutil > /dev/null 2>&1")

    Dir.mktmpdir("distribute-e2e") do |dir|
      ipa = write_ipa(dir)

      summary = File.join(dir, "summary.md")
      File.write(summary, "")
      harness = File.join(dir, "harness.rb")
      File.write(harness, distribute_harness(ipa, summary, internal_groups: ["group-a"], dry_run: true))

      output, error_output, run = Open3.capture3(ENV.to_h, "ruby", harness)
      assert run.success?, "script failed:\n#{output}\n#{error_output}"

      assert_includes output,
                      "TestFlight group group-a (Internal) is an internal group; build 983 is added to it automatically."
      assert_includes output,
                      "Dry run: assign external group group-b (External) build 983 " \
                      "via POST /v1/builds/build-983/relationships/betaGroups."
      assert_match(/^WRITES=$/, output)
    end
  end

  private

  def write_ipa(dir)
    ipa = File.join(dir, "Shogo-test.ipa")
    app_dir = File.join(dir, "Payload", "Shogo.app")
    FileUtils.mkdir_p(app_dir)
    File.write(File.join(app_dir, "Info.plist"), <<~PLIST)
      <?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0">
      <dict>
      <key>CFBundleIdentifier</key><string>ai.shogo.app</string>
      <key>CFBundleVersion</key><string>983</string>
      <key>CFBundleShortVersionString</key><string>2.4.9</string>
      </dict>
      </plist>
    PLIST
    _out, error, status = Open3.capture3("zip", "-qr", ipa, "Payload", chdir: dir)
    assert status.success?, "zip failed: #{error}"
    ipa
  end

  def distribute_harness(ipa, summary, already_assigned: [], internal_groups: [], dry_run: false)
    <<~RUBY
      require #{File.join(SCRIPTS, 'lib/app-store-connect').inspect}
      require #{File.join(SCRIPTS, 'lib/ios-app').inspect}

      WRITES = []

      class AppStoreConnectClient
        def request(request_class, path, body = nil)
          method = request_class::METHOD
          case path
          when %r{\\A/v1/apps\\?}
            { "data" => [{ "id" => "222", "attributes" => { "name" => "shogo", "bundleId" => "ai.shogo.app" } }] }
          when %r{\\A/v1/apps/999\\z}
            { "data" => { "id" => "999", "attributes" => { "name" => "shogo mac", "bundleId" => "ai.shogo.mac" } } }
          when %r{\\A/v1/builds\\?.*filter%5Bversion%5D=983}
            { "data" => [{ "id" => "build-983", "attributes" => { "version" => "983", "processingState" => "VALID" } }] }
          when %r{\\A/v1/builds/([^/]+)/relationships/betaGroups\\z}
            raise "expected POST, got \#{method} \#{path}" unless method == "POST"
            relationship = body.fetch(:data).first
            raise "expected a betaGroups relationship, got \#{body.inspect}" unless relationship.fetch(:type) == "betaGroups"
            id = relationship.fetch(:id)
            WRITES << "\#{path}|\#{id}"
            raise AppStoreConnectError.new(409, "{\\"errors\\":[]}") if ALREADY_ASSIGNED.include?(id)
            {}
          when %r{\\A/v1/betaGroups/([^/]+)\\z}
            raise "expected GET, got \#{method} \#{path}" unless method == "GET"
            group = Regexp.last_match(1)
            internal = INTERNAL_GROUPS.include?(group)
            { "data" => { "id" => group, "type" => "betaGroups", "attributes" => {
              "name" => internal ? "Internal" : "External",
              "isInternalGroup" => internal,
              "hasAccessToAllBuilds" => internal,
            } } }
          else
            raise "unexpected \#{method} request \#{path}"
          end
        end
      end

      ALREADY_ASSIGNED = #{already_assigned.inspect}
      INTERNAL_GROUPS = #{internal_groups.inspect}

      at_exit { puts "WRITES=" + WRITES.join(",") }

      ENV["ASC_KEY_ID"] = "key"
      ENV["ASC_ISSUER_ID"] = "issuer"
      ENV["ASC_PRIVATE_KEY"] = "unused-because-http-is-stubbed"
      ENV["ASC_APP_ID"] = "999"
      ENV["TESTFLIGHT_BUILD_NUMBER"] = "982"
      ENV["TESTFLIGHT_GROUP_IDS"] = "group-a,group-b"
      ENV["TESTFLIGHT_POLL_INTERVAL_SECONDS"] = "0"
      ENV["TESTFLIGHT_PROCESSING_TIMEOUT_SECONDS"] = "10"
      ENV["TESTFLIGHT_GRACE_SECONDS"] = "0"
      ENV["TESTFLIGHT_IPA_PATH"] = #{ipa.inspect}
      ENV["GITHUB_STEP_SUMMARY"] = #{summary.inspect}

      ARGV.replace(["--dry-run"]) if #{dry_run}

      load #{File.join(SCRIPTS, 'testflight-distribute.rb').inspect}
    RUBY
  end
end

class AppStoreConnectClientTest < Minitest::Test
  # SHO-733: the 2.7.8 submission died on one HTTP 401 with a token that was
  # seconds old. The client now retries once with a freshly minted token and
  # logs the path, duration and token age so a second one can be diagnosed.
  def test_a_401_is_retried_once_with_a_fresh_token
    responses = [
      http_response(401, "{\"errors\":[{\"status\":\"401\"}]}"),
      http_response(200, "{\"data\":\"ok\"}"),
    ]
    authorizations = []
    with_stubbed_http(responses, authorizations) do
      mints = 0
      client = AppStoreConnectClient.new(user_agent: "shogo-ios-test") do
        mints += 1
        "token-#{mints}"
      end
      output, _error = capture_io do
        result = client.get("/v1/apps?filter[bundleId]=ai.shogo.app")
        assert_equal({ "data" => "ok" }, result)
      end

      assert_equal 2, mints
      assert_equal ["Bearer token-1", "Bearer token-2"], authorizations
      assert_includes output, "HTTP 401 for GET /v1/apps?filter[bundleId]=ai.shogo.app"
      assert_includes output, "retrying once with a fresh token"
    end
  end

  def test_a_second_401_fails_the_request
    responses = [http_response(401, "{}"), http_response(401, "{\"errors\":[]}")]
    with_stubbed_http(responses, []) do
      mints = 0
      client = AppStoreConnectClient.new do
        mints += 1
        "token-#{mints}"
      end
      capture_io do
        error = assert_raises(AppStoreConnectError) { client.get("/v1/apps") }
        assert_equal 401, error.status
      end

      assert_equal 2, mints
    end
  end

  private

  def http_response(code, body)
    klass = code == 200 ? Net::HTTPOK : Net::HTTPUnauthorized
    response = klass.new("1.1", code.to_s, code == 200 ? "OK" : "Unauthorized")
    response.instance_variable_set(:@body, body)
    response.instance_variable_set(:@read, true)
    response
  end

  def with_stubbed_http(responses, authorizations)
    original = Net::HTTP.method(:start)
    Net::HTTP.define_singleton_method(:start) do |_host, _port, **_options, &block|
      http = Object.new
      http.define_singleton_method(:request) do |request|
        authorizations << request["Authorization"]
        responses.shift
      end
      block.call(http)
    end
    yield
  ensure
    Net::HTTP.define_singleton_method(:start, original)
  end
end

# SHO-733: a failed App Store submission used to leave the version stuck —
# re-running aborted with "Version 2.7.8 already exists in state
# READY_FOR_REVIEW". A same-version READY_FOR_REVIEW is now resumed: the build
# is re-attached when it differs, the open review submission and its item are
# reused, and the submission is submitted. --dry-run makes no writes.
class AppStoreSubmitReviewTest < Minitest::Test
  VERSION_PAYLOAD_278 = {
    "data" => [
      { "id" => "v-278", "attributes" => { "versionString" => "2.7.8", "appVersionState" => "READY_FOR_REVIEW" } },
    ],
  }.freeze

  def test_a_ready_for_review_version_with_the_build_attached_resumes_and_submits
    output, error_output, run, = submit

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "Version 2.7.8 already exists in state READY_FOR_REVIEW (open submission); resuming it."
    assert_includes output, "Build 1030 is already attached to version 2.7.8."
    assert_includes output, "Reusing open review submission sub-open (READY_FOR_REVIEW)."
    assert_includes output, "Version 2.7.8 is already an item of review submission sub-open."
    assert_includes output, "Submitted version 2.7.8 (build 1030) for App Store review: WAITING_FOR_REVIEW."
    assert_includes output, "WRITES=1"
    assert_includes output,
                    "WRITE /v1/reviewSubmissions/sub-open|" \
                    "{\"data\":{\"type\":\"reviewSubmissions\",\"id\":\"sub-open\",\"attributes\":{\"submitted\":true}}}"
    refute_includes output, "POST /v1/reviewSubmissionItems"
    refute_includes output, "POST /v1/appStoreVersions"
  end

  def test_a_ready_for_review_version_with_a_different_build_reattaches_it
    output, error_output, run, = submit(attached_build: "build-1028")

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "Attached build 1030 to version 2.7.8."
    assert_includes output, "Submitted version 2.7.8 (build 1030) for App Store review: WAITING_FOR_REVIEW."
    assert_includes output, "WRITES=2"
    assert_includes output,
                    "WRITE /v1/appStoreVersions/v-278/relationships/build|" \
                    "{\"data\":{\"type\":\"builds\",\"id\":\"build-1030\"}}"
    assert_includes output, "WRITE /v1/reviewSubmissions/sub-open|"
  end

  def test_a_version_already_waiting_for_review_with_the_build_does_nothing
    output, error_output, run, = submit(version_state: "WAITING_FOR_REVIEW")

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "Version 2.7.8 is already WAITING_FOR_REVIEW with build 1030; nothing to do."
    assert_includes output, "WRITES=0"
  end

  def test_dry_run_reads_a_half_done_submission_and_writes_nothing
    localizations = [{ "id" => "loc-1", "attributes" => { "locale" => "en-US", "whatsNew" => "" } }]
    output, error_output, run, = submit(attached_build: "build-1028", dry_run: true, localizations: localizations)

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "Dry run: would attach build 1030 to version 2.7.8 (currently build-1028)."
    assert_includes output, "Dry run: would set What's New for en-US."
    assert_includes output, "Reusing open review submission sub-open (READY_FOR_REVIEW)."
    assert_includes output, "Dry run: would submit version 2.7.8 (build 1030) as review submission sub-open."
    assert_includes output, "WRITES=0"
  end

  private

  def submit(version_state: "READY_FOR_REVIEW", attached_build: "build-1030", dry_run: false, localizations: [])
    Dir.mktmpdir do |dir|
      harness = File.join(dir, "harness.rb")
      summary = File.join(dir, "summary.md")
      File.write(harness, submit_harness(version_state, attached_build, dry_run, localizations, summary))
      output, error_output, run = Open3.capture3("ruby", harness)
      [output, error_output, run, (File.exist?(summary) ? File.read(summary) : "")]
    end
  end

  def submit_harness(version_state, attached_build, dry_run, localizations, summary)
    <<~RUBY
      require #{File.join(SCRIPTS, 'lib/app-store-connect').inspect}

      VERSION_STATE = #{version_state.inspect}
      ATTACHED_BUILD = #{attached_build.inspect}
      LOCALIZATIONS = #{localizations.inspect}
      WRITES = []

      class AppStoreConnectClient
        def initialize(user_agent: nil); end

        def get(path)
          case path
          when %r{\\A/v1/apps\\?}
            { "data" => [{ "id" => "6769701378", "attributes" => { "name" => "Shogo AI", "bundleId" => "ai.shogo.app" } }] }
          when %r{\\A/v1/apps/6769701378\\z}
            { "data" => { "id" => "6769701378", "attributes" => { "name" => "Shogo AI", "bundleId" => "ai.shogo.app" } } }
          when %r{\\A/v1/builds\\?}
            { "data" => [{ "id" => "build-1030", "attributes" => { "version" => "1030", "processingState" => "VALID" } }] }
          when %r{\\A/v1/apps/6769701378/appStoreVersions\\?}
            { "data" => [{ "id" => "v-278", "attributes" => { "versionString" => "2.7.8", "appVersionState" => VERSION_STATE } }] }
          when %r{\\A/v1/appStoreVersions/v-278/build\\z}
            { "data" => ATTACHED_BUILD ? { "id" => ATTACHED_BUILD } : nil }
          when %r{\\A/v1/appStoreVersions/v-278/appStoreVersionLocalizations\\?}
            { "data" => LOCALIZATIONS }
          when %r{\\A/v1/reviewSubmissions\\?}
            { "data" => [{ "id" => "sub-open", "attributes" => { "state" => "READY_FOR_REVIEW" } }] }
          when %r{\\A/v1/reviewSubmissions/([^/]+)/items\\?}
            { "data" => [{ "relationships" => { "appStoreVersion" => { "data" => { "type" => "appStoreVersions", "id" => "v-278" } } } }] }
          else
            raise "unexpected GET \#{path}"
          end
        end

        def post(path, body)
          WRITES << "\#{path}|POST|\#{JSON.generate(body)}"
          { "data" => { "id" => "created", "attributes" => { "state" => "READY_FOR_REVIEW" } } }
        end

        def patch(path, body)
          WRITES << "\#{path}|\#{JSON.generate(body)}"
          if path == "/v1/reviewSubmissions/sub-open"
            { "data" => { "id" => "sub-open", "attributes" => { "state" => "WAITING_FOR_REVIEW" } } }
          else
            { "data" => { "id" => "v-278" } }
          end
        end
      end

      at_exit do
        WRITES.each { |write| puts "WRITE \#{write}" }
        puts "WRITES=\#{WRITES.length}"
      end

      ENV["ASC_KEY_ID"] = "key"
      ENV["ASC_ISSUER_ID"] = "issuer"
      ENV["ASC_PRIVATE_KEY"] = "unused-because-http-is-stubbed"
      ENV["ASC_APP_ID"] = ""
      ENV["APP_BUNDLE_ID"] = "ai.shogo.app"
      ENV["APP_VERSION"] = "2.7.8"
      ENV["APP_STORE_BUILD_NUMBER"] = "1030"
      ENV["APP_STORE_POLL_INTERVAL_SECONDS"] = "0"
      ENV["APP_STORE_PROCESSING_TIMEOUT_SECONDS"] = "10"
      ENV["APP_STORE_GRACE_SECONDS"] = "0"
      ENV["GITHUB_STEP_SUMMARY"] = #{summary.inspect}

      ARGV.replace(["--dry-run"]) if #{dry_run}

      load #{File.join(SCRIPTS, 'app-store-submit-review.rb').inspect}
    RUBY
  end
end

class SparseCheckoutTest < Minitest::Test
  WORKFLOWS = File.expand_path("../workflows", SCRIPTS)

  # A job that checks out a file list and then runs a script whose
  # `require_relative` reaches outside that list dies with LoadError before it
  # ever talks to Apple — and only on a tag push, which is how four releases
  # were lost (SHO-282). Every sparse-checkout block must cover its scripts'
  # requires.
  def test_every_sparse_checkout_covers_its_scripts_requires
    blocks = sparse_checkout_blocks
    refute_empty blocks, "no sparse-checkout blocks found in #{WORKFLOWS}"

    blocks.each do |workflow, job, entries|
      entries.select { |entry| entry.end_with?(".rb") }.each do |entry|
        script = File.join(REPO, entry)
        assert File.file?(script), "#{workflow} #{job}: sparse-checkout lists #{entry}, which does not exist"

        require_targets(script).each do |target|
          assert covered?(entries, target),
                 "#{workflow} #{job}: #{entry} requires #{target}, which its sparse-checkout does not include " \
                 "(#{entries.join(', ')})"
        end
      end
    end
  end

  private

  def sparse_checkout_blocks
    Dir[File.join(WORKFLOWS, "*.yml")].sort.flat_map do |workflow|
      document = YAML.safe_load(File.read(workflow, encoding: "UTF-8"), aliases: true) || {}
      (document["jobs"] || {}).flat_map do |job_name, job|
        steps = (job || {})["steps"] || []
        steps.map do |step|
          entries = step.dig("with", "sparse-checkout")
          next if entries.nil?

          [File.basename(workflow), job_name, entries.lines.map(&:strip).reject(&:empty?)]
        end.compact
      end
    end
  end

  # Repo-relative paths of everything a script pulls in with require_relative.
  def require_targets(script)
    File.read(script, encoding: "UTF-8").scan(/require_relative\s+["']([^"']+)["']/).flatten.map do |target|
      path = File.expand_path(target, File.dirname(script))
      path += ".rb" unless path.end_with?(".rb")
      path.delete_prefix("#{REPO}/")
    end
  end

  def covered?(entries, target)
    entries.any? do |entry|
      entry == target || (entry.end_with?("/") ? target.start_with?(entry) : target.start_with?("#{entry}/"))
    end
  end
end

class WaitForBuildTest < Minitest::Test
  APP = AppStoreApp.new("111", "ai.shogo.app", "shogo")

  def client_for(build_responses, recent = [])
    responses = build_responses.dup
    lambda_client = FakeClient.new do |path|
      if path.start_with?("/v1/builds?filter%5Bapp%5D=111&filter%5Bversion%5D")
        responses.shift || builds_payload([])
      elsif path.start_with?("/v1/builds?")
        builds_payload(recent)
      else
        raise "unexpected #{path}"
      end
    end
    lambda_client
  end

  def test_returns_the_build_once_it_is_valid
    client = client_for([builds_payload([{ "version" => "982", "processingState" => "PROCESSING" }]),
                         builds_payload([{ "version" => "982", "processingState" => "VALID" }])])

    build = wait_for_build(client, APP, "982", poll_interval: 0, timeout_seconds: 5, grace_seconds: 0)

    assert_equal "b982", build.fetch("id")
  end

  def test_fails_when_the_app_record_has_no_builds_at_all
    client = client_for([], [])

    error = assert_raises(ReleaseConfigError) do
      wait_for_build(client, APP, "982", poll_interval: 0, timeout_seconds: 5, grace_seconds: 0)
    end
    assert_includes error.message, "has no builds at all"
    assert_includes error.message, "the upload did not land in this app record"
  end

  def test_fails_when_the_app_only_has_older_builds
    client = client_for([], [{ "version" => "955", "processingState" => "VALID", "uploadedDate" => "2026-10-01T00:00:00Z" }])

    error = assert_raises(ReleaseConfigError) do
      wait_for_build(client, APP, "982", poll_interval: 0, timeout_seconds: 5, grace_seconds: 0)
    end
    assert_includes error.message, "newest build is 955"
    assert_includes error.message, "different app record or team"
  end

  def test_keeps_waiting_while_the_app_has_newer_builds
    client = client_for([], [{ "version" => "984", "processingState" => "VALID" }])

    error = assert_raises(ReleaseConfigError) do
      wait_for_build(client, APP, "982", poll_interval: 0, timeout_seconds: 0.2, grace_seconds: 0)
    end
    assert_includes error.message, "Timed out"
    assert_includes error.message, "build 984"
  end

  def test_fails_immediately_when_apple_rejected_the_build
    client = client_for([builds_payload([{ "version" => "982", "processingState" => "INVALID" }])])

    error = assert_raises(ReleaseConfigError) do
      wait_for_build(client, APP, "982", poll_interval: 0, timeout_seconds: 60, grace_seconds: 0)
    end
    assert_includes error.message, "processing state INVALID"
  end
end

# SHO-730: ios.yml mode=withdraw-review cancels the App Review submission of a
# bad build so it cannot be approved while its replacement is built (2.7.7/1028
# trapped at launch on iOS 27). These run the real script against a stubbed
# App Store Connect client.
class WithdrawAppStoreReviewTest < Minitest::Test
  def withdraw(submissions:, items: {}, versions: {}, version: "2.7.7")
    Dir.mktmpdir do |dir|
      harness = File.join(dir, "harness.rb")
      summary = File.join(dir, "summary.md")
      File.write(harness, withdraw_harness(submissions, items, versions, version, summary))
      output, error_output, run = Open3.capture3("ruby", harness)
      [output, error_output, run, (File.exist?(summary) ? File.read(summary) : "")]
    end
  end

  def submission(id, state)
    { "id" => id, "attributes" => { "state" => state } }
  end

  def version_items(version_id)
    [{ "relationships" => { "appStoreVersion" => { "data" => { "type" => "appStoreVersions", "id" => version_id } } } }]
  end

  def test_cancels_only_the_review_submission_for_the_requested_version
    output, error_output, run, summary = withdraw(
      submissions: [submission("s-277", "WAITING_FOR_REVIEW"), submission("s-278", "IN_REVIEW")],
      items: { "s-277" => version_items("v-277"), "s-278" => version_items("v-278") },
      versions: { "v-277" => "2.7.7", "v-278" => "2.7.8" },
    )

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "Withdrew review submission s-277 (was WAITING_FOR_REVIEW)"
    refute_includes output, "s-278"
    assert_includes output, "PATCHED=/v1/reviewSubmissions/s-277|canceled=true"
    assert_includes summary, "2.7.7"
  end

  def test_withdraws_every_active_submission_when_no_version_is_given
    output, error_output, run, = withdraw(
      submissions: [submission("s-277", "WAITING_FOR_REVIEW"), submission("s-278", "IN_REVIEW")],
      version: "",
    )

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "PATCHED=/v1/reviewSubmissions/s-277|canceled=true,/v1/reviewSubmissions/s-278|canceled=true"
  end

  def test_exits_clean_when_no_submission_is_active
    output, error_output, run, = withdraw(
      submissions: [submission("s-277", "COMPLETE")],
      version: "2.7.7",
    )

    assert run.success?, "script failed:\n#{output}\n#{error_output}"
    assert_includes output, "No active iOS review submission for version 2.7.7"
    assert_includes output, "PATCHED="
  end

  def test_aborts_when_the_version_is_not_in_review_but_another_one_is
    output, error_output, run, = withdraw(
      submissions: [submission("s-278", "WAITING_FOR_REVIEW")],
      items: { "s-278" => version_items("v-278") },
      versions: { "v-278" => "2.7.8" },
      version: "2.7.7",
    )

    refute run.success?, "expected the script to fail when the filter matched nothing while 2.7.8 is in review"
    assert_includes error_output, "No active review submission matches version 2.7.7"
    assert_includes output, "PATCHED="
  end

  private

  def withdraw_harness(submissions, items, versions, version, summary)
    <<~RUBY
      require #{File.join(SCRIPTS, 'lib/app-store-connect').inspect}

      SUBMISSIONS = #{submissions.inspect}
      ITEMS = #{items.inspect}
      VERSIONS = #{versions.inspect}
      PATCHED = []

      class AppStoreConnectClient
        def initialize(user_agent: nil); end

        def get(path)
          case path
          when %r{\\A/v1/apps\\?}
            { "data" => [{ "id" => "6769701378", "attributes" => { "name" => "Shogo AI", "bundleId" => "ai.shogo.app" } }] }
          when %r{\\A/v1/reviewSubmissions\\?}
            { "data" => SUBMISSIONS }
          when %r{\\A/v1/reviewSubmissions/([^/]+)/items\\?}
            { "data" => ITEMS.fetch(Regexp.last_match(1), []) }
          when %r{\\A/v1/appStoreVersions/([^/]+)\\z}
            id = Regexp.last_match(1)
            { "data" => { "id" => id, "attributes" => { "versionString" => VERSIONS.fetch(id) } } }
          else
            raise "unexpected GET \#{path}"
          end
        end

        def patch(path, body)
          PATCHED << [path, body.dig(:data, :attributes, :canceled)]
          { "data" => { "id" => path[%r{reviewSubmissions/([^/]+)\\z}, 1], "attributes" => { "state" => "CANCELING" } } }
        end
      end

      at_exit do
        puts "PATCHED=" + PATCHED.map { |path, canceled| "\#{path}|canceled=\#{canceled}" }.join(",")
      end

      ENV["ASC_KEY_ID"] = "key"
      ENV["ASC_ISSUER_ID"] = "issuer"
      ENV["ASC_PRIVATE_KEY"] = "unused-because-http-is-stubbed"
      ENV["ASC_APP_ID"] = ""
      ENV["APP_BUNDLE_ID"] = "ai.shogo.app"
      ENV["APP_VERSION"] = #{version.inspect}
      ENV["WITHDRAW_REASON"] = ""
      ENV["GITHUB_STEP_SUMMARY"] = #{summary.inspect}

      load #{File.join(SCRIPTS, 'withdraw-app-store-review.rb').inspect}
    RUBY
  end
end
