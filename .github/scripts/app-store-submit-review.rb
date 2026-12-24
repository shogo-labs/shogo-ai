#!/usr/bin/env ruby
# Submits an already-uploaded, processed build for App Store review:
#   1. find the build by build number (waits until it is VALID)
#   2. find or create the editable App Store version for APP_VERSION
#   3. attach the build and fill any empty "What's New" text
#   4. create (or reuse) a review submission and submit it
#
# Safe to re-run: a version already waiting for or in review with this build
# exits successfully, and a draft submission left by a failed run is reused.
# The API key must have the App Manager (or Admin) role.

require_relative "lib/app-store-connect"

EDITABLE_STATES = %w[
  PREPARE_FOR_SUBMISSION
  DEVELOPER_REJECTED
  REJECTED
  METADATA_REJECTED
  INVALID_BINARY
].freeze
# A version inside an open review submission is a half-done run: a previous
# run created/renamed/attached it and then died before submitting (SHO-733:
# 2.7.8 hit a 401 right after attaching build 1030). Re-running resumes it —
# re-attaching the build when it differs, reusing the open submission and its
# item, then submitting.
RESUMABLE_VERSION_STATES = (EDITABLE_STATES + %w[READY_FOR_REVIEW]).freeze
SUBMITTED_STATES = %w[WAITING_FOR_REVIEW IN_REVIEW PENDING_APPLE_RELEASE PENDING_DEVELOPER_RELEASE].freeze
OPEN_SUBMISSION_STATES = %w[READY_FOR_REVIEW].freeze
ACTIVE_SUBMISSION_STATES = %w[WAITING_FOR_REVIEW IN_REVIEW UNRESOLVED_ISSUES].freeze
WHATS_NEW_LIMIT = 4000

key_id = required_env("ASC_KEY_ID")
issuer_id = required_env("ASC_ISSUER_ID")
private_key = required_env("ASC_PRIVATE_KEY")
# ASC_APP_ID is only an assertion: the app record is resolved from the bundle id
# so a stale secret cannot silently filter every build query to zero rows
# (SHO-282).
configured_app_id = ENV["ASC_APP_ID"].to_s
bundle_id = ENV["APP_BUNDLE_ID"].to_s
bundle_id = "ai.shogo.app" if bundle_id.empty?
build_number = required_env("APP_STORE_BUILD_NUMBER")
version_string = required_env("APP_VERSION")
whats_new = ENV.fetch("APP_STORE_WHATS_NEW", "").strip
whats_new = "Bug fixes and improvements." if whats_new.empty?
whats_new = whats_new[0, WHATS_NEW_LIMIT]
poll_interval = Integer(ENV.fetch("APP_STORE_POLL_INTERVAL_SECONDS", "30"))
timeout_seconds = Integer(ENV.fetch("APP_STORE_PROCESSING_TIMEOUT_SECONDS", "1800"))
# --dry-run reads the app, the build, the version and the submission (GET only)
# and prints what it would do, so the state machine can be checked against the
# live account without changing it.
dry_run = ARGV.include?("--dry-run")

client = AppStoreConnectClient.new(user_agent: "shogo-ios-app-store-review") do
  app_store_connect_token(key_id, issuer_id, private_key)
end

def version_state(version)
  attrs = version.fetch("attributes", {})
  (attrs["appVersionState"] || attrs["appStoreState"]).to_s
end

def summary(lines)
  return unless ENV["GITHUB_STEP_SUMMARY"]

  File.open(ENV["GITHUB_STEP_SUMMARY"], "a") do |file|
    file.puts "## App Store review"
    file.puts
    lines.each { |line| file.puts "- #{line}" }
  end
end

begin
  # 1. Build ------------------------------------------------------------------
  app, warnings = resolve_app_for_bundle(client, bundle_id, configured_app_id)
  warnings.each { |warning| puts "::warning::#{warning}" }
  puts "Submitting #{app.name} (#{app.bundle_id}, id #{app.id}) version #{version_string} build #{build_number}."

  build = wait_for_build(
    client,
    app,
    build_number,
    poll_interval: poll_interval,
    timeout_seconds: timeout_seconds,
    grace_seconds: Integer(ENV.fetch("APP_STORE_GRACE_SECONDS", "900")),
  )
  app_id = app.id
  build_id = build.fetch("id")

  # 2. App Store version ------------------------------------------------------
  versions = client
    .get("/v1/apps/#{app_id}/appStoreVersions?filter[platform]=IOS&limit=50")
    .fetch("data", [])

  same = versions.find { |v| v.dig("attributes", "versionString") == version_string }
  if same && SUBMITTED_STATES.include?(version_state(same))
    attached = client.get("/v1/appStoreVersions/#{same.fetch("id")}/build").dig("data", "id")
    if attached == build_id
      puts "Version #{version_string} is already #{version_state(same)} with build #{build_number}; nothing to do."
      summary(["**Version:** #{version_string}", "**Build:** #{build_number}", "**State:** #{version_state(same)} (already submitted)"])
      exit 0
    end
    abort "::error::Version #{version_string} is already #{version_state(same)} with a different build. " \
          "Remove it from review in App Store Connect, or release under a new version number."
  end
  if same && !RESUMABLE_VERSION_STATES.include?(version_state(same))
    abort "::error::Version #{version_string} already exists in state #{version_state(same)}. Bump the version to release again."
  end
  if same && version_state(same) == "READY_FOR_REVIEW"
    puts "Version #{version_string} already exists in state READY_FOR_REVIEW (open submission); resuming it."
  end

  version = same || versions.find { |v| EDITABLE_STATES.include?(version_state(v)) }
  if version.nil?
    in_review = versions.find { |v| SUBMITTED_STATES.include?(version_state(v)) }
    if in_review
      abort "::error::Version #{in_review.dig("attributes", "versionString")} is #{version_state(in_review)}. " \
            "Apple allows one version in review at a time; release or withdraw it, then re-run this job."
    end
    if dry_run
      puts "Dry run: no version #{version_string} and no editable version to rename; would create it and " \
           "attach build #{build_number}, then submit for review."
      summary(["**Version:** #{version_string}", "**Build:** #{build_number}", "**State:** dry run (would create and submit)"])
      exit 0
    end
    version = client.post(
      "/v1/appStoreVersions",
      {
        data: {
          type: "appStoreVersions",
          attributes: { platform: "IOS", versionString: version_string },
          relationships: { app: { data: { type: "apps", id: app_id } } },
        },
      },
    ).fetch("data")
    puts "Created App Store version #{version_string}."
  elsif version.dig("attributes", "versionString") != version_string
    old = version.dig("attributes", "versionString")
    if dry_run
      puts "Dry run: would rename editable App Store version #{old} to #{version_string}."
    else
      version = client.patch(
        "/v1/appStoreVersions/#{version.fetch("id")}",
        { data: { type: "appStoreVersions", id: version.fetch("id"), attributes: { versionString: version_string } } },
      ).fetch("data")
      puts "Renamed editable App Store version #{old} to #{version_string}."
    end
  else
    puts "Using existing App Store version #{version_string} (#{version_state(version)})."
  end
  version_id = version.fetch("id")

  # 3. Build + release notes --------------------------------------------------
  attached_build = client.get("/v1/appStoreVersions/#{version_id}/build").dig("data", "id")
  if attached_build == build_id
    puts "Build #{build_number} is already attached to version #{version_string}."
  elsif dry_run
    puts "Dry run: would attach build #{build_number} to version #{version_string} (currently #{attached_build || 'none'})."
  else
    client.patch(
      "/v1/appStoreVersions/#{version_id}/relationships/build",
      { data: { type: "builds", id: build_id } },
    )
    puts "Attached build #{build_number} to version #{version_string}."
  end

  localizations = client
    .get("/v1/appStoreVersions/#{version_id}/appStoreVersionLocalizations?limit=50")
    .fetch("data", [])
  localizations.each do |loc|
    next unless loc.dig("attributes", "whatsNew").to_s.strip.empty?

    if dry_run
      puts "Dry run: would set What's New for #{loc.dig("attributes", "locale")}."
      next
    end

    client.patch(
      "/v1/appStoreVersionLocalizations/#{loc.fetch("id")}",
      { data: { type: "appStoreVersionLocalizations", id: loc.fetch("id"), attributes: { whatsNew: whats_new } } },
    )
    puts "Set What's New for #{loc.dig("attributes", "locale")}."
  end

  # 4. Review submission ------------------------------------------------------
  submissions = client
    .get("/v1/reviewSubmissions?filter[app]=#{app_id}&filter[platform]=IOS&limit=20")
    .fetch("data", [])
  active = submissions.find { |s| ACTIVE_SUBMISSION_STATES.include?(s.dig("attributes", "state")) }
  if active
    abort "::error::Review submission #{active.fetch("id")} is #{active.dig("attributes", "state")}. " \
          "Resolve it in App Store Connect, then re-run this job."
  end

  submission = submissions.find { |s| OPEN_SUBMISSION_STATES.include?(s.dig("attributes", "state")) }
  if submission
    puts "Reusing open review submission #{submission.fetch("id")} (#{submission.dig("attributes", "state")})."
  elsif dry_run
    puts "Dry run: would create a review submission for version #{version_string} and submit it."
    summary(["**Version:** #{version_string}", "**Build:** #{build_number}", "**State:** dry run (would submit)"])
    exit 0
  else
    submission = client.post(
      "/v1/reviewSubmissions",
      {
        data: {
          type: "reviewSubmissions",
          attributes: { platform: "IOS" },
          relationships: { app: { data: { type: "apps", id: app_id } } },
        },
      },
    ).fetch("data")
    puts "Created review submission #{submission.fetch("id")}."
  end
  submission_id = submission.fetch("id")

  items = client.get("/v1/reviewSubmissions/#{submission_id}/items?include=appStoreVersion&limit=50").fetch("data", [])
  if items.any? { |item| item.dig("relationships", "appStoreVersion", "data", "id") == version_id }
    puts "Version #{version_string} is already an item of review submission #{submission_id}."
  elsif dry_run
    puts "Dry run: would add version #{version_string} to review submission #{submission_id} and submit it."
    summary(["**Version:** #{version_string}", "**Build:** #{build_number}", "**State:** dry run (would submit)"])
    exit 0
  else
    client.post(
      "/v1/reviewSubmissionItems",
      {
        data: {
          type: "reviewSubmissionItems",
          relationships: {
            reviewSubmission: { data: { type: "reviewSubmissions", id: submission_id } },
            appStoreVersion: { data: { type: "appStoreVersions", id: version_id } },
          },
        },
      },
    )
  end

  if dry_run
    puts "Dry run: would submit version #{version_string} (build #{build_number}) as review submission #{submission_id}."
    summary(["**Version:** #{version_string}", "**Build:** #{build_number}", "**State:** dry run (would submit)"])
    exit 0
  end

  result = client.patch(
    "/v1/reviewSubmissions/#{submission_id}",
    { data: { type: "reviewSubmissions", id: submission_id, attributes: { submitted: true } } },
  ).fetch("data")
  state = result.dig("attributes", "state")
  puts "Submitted version #{version_string} (build #{build_number}) for App Store review: #{state}."
  summary([
    "**Version:** #{version_string}",
    "**Build:** #{build_number}",
    "**Submission:** `#{submission_id}` → #{state}",
  ])
rescue AppStoreConnectError => e
  if e.status == 403
    abort "::error::App Store Connect refused the request (HTTP 403). The ASC_KEY_ID API key needs the " \
          "App Manager or Admin role to submit for review. #{e.body}"
  end
  abort "::error::#{e.message}"
rescue ReleaseConfigError => e
  abort "::error::#{e.message}"
end
