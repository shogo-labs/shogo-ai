#!/usr/bin/env ruby
# Waits for an already-uploaded build to finish processing in App Store
# Connect, then attaches it to the TestFlight groups.
#
# Every fact about the build comes from the IPA itself — its bundle id, its
# CFBundleVersion — never from GITHUB_RUN_NUMBER. Polling a build number that
# was never uploaded is indistinguishable from "Apple is slow", which is how
# four releases died at a 2 hour timeout claiming "Build 982 was not found"
# (SHO-282). A wrong app record or a build that landed somewhere else now fails
# fast, naming the app it queried and the builds that do exist.

require_relative "lib/app-store-connect"
require_relative "lib/ios-app"

key_id = required_env("ASC_KEY_ID")
issuer_id = required_env("ASC_ISSUER_ID")
private_key = required_env("ASC_PRIVATE_KEY")
configured_app_id = ENV["ASC_APP_ID"].to_s
bundle_id = ENV["TESTFLIGHT_BUNDLE_ID"].to_s
bundle_id = "ai.shogo.app" if bundle_id.empty?
expected_build_number = required_env("TESTFLIGHT_BUILD_NUMBER")
group_ids = required_env("TESTFLIGHT_GROUP_IDS").split(",").map(&:strip).reject(&:empty?)
poll_interval = Integer(ENV.fetch("TESTFLIGHT_POLL_INTERVAL_SECONDS", "30"))
timeout_seconds = Integer(ENV.fetch("TESTFLIGHT_PROCESSING_TIMEOUT_SECONDS", "1800"))
grace_seconds = Integer(ENV.fetch("TESTFLIGHT_GRACE_SECONDS", "900"))
ipa_path = ENV["TESTFLIGHT_IPA_PATH"].to_s
# --dry-run reads the app, the build and each group (GET only) and prints what
# it would assign, so the group logic can be checked against the live account.
dry_run = ARGV.include?("--dry-run")

info = nil
if !ipa_path.empty? && File.file?(ipa_path)
  info = IosApp.read_ipa(ipa_path)
  puts "IPA #{ipa_path}"
  puts "  CFBundleIdentifier:          #{info.bundle_id}"
  puts "  CFBundleShortVersionString:  #{info.short_version}"
  puts "  CFBundleVersion:             #{info.build_number}"
else
  puts "No IPA available (TESTFLIGHT_IPA_PATH is #{ipa_path.empty? ? 'unset' : ipa_path}); trusting TESTFLIGHT_BUILD_NUMBER."
end

release = IosApp.release(info, expected_build_number: expected_build_number, fallback_bundle_id: bundle_id)
build_number = release.build_number
bundle_id = release.bundle_id
short_version = release.short_version

if release.mismatch?
  puts "::warning::The IPA's CFBundleVersion is #{info.build_number} but the workflow expected " \
       "#{expected_build_number}. App Store Connect is queried with the IPA's value."
end

summary_lines = [
  "**Bundle id:** `#{bundle_id}`",
  "**Marketing version:** `#{short_version || 'unknown'}`",
  "**Build (from the IPA):** `#{build_number}`",
]
summary_lines << "**Build (expected by the workflow):** `#{expected_build_number}`" if release.mismatch?

begin
  client = AppStoreConnectClient.new(user_agent: "shogo-ios-testflight-distributor") do
    app_store_connect_token(key_id, issuer_id, private_key)
  end

  app, warnings = resolve_app_for_bundle(client, bundle_id, configured_app_id)
  warnings.each { |warning| puts "::warning::#{warning}" }
  puts "Distributing build #{build_number} to #{app.name} (#{app.bundle_id}, id #{app.id})."
  summary_lines << "**App:** #{app.name} (`#{app.id}`)"

  build = wait_for_build(
    client,
    app,
    build_number,
    poll_interval: poll_interval,
    timeout_seconds: timeout_seconds,
    grace_seconds: grace_seconds,
  )

  build_id = build.fetch("id")

  # App Store Connect has repeatedly changed the shape of this call. Two facts
  # hold (SHO-733, ios-v2.7.8):
  #
  #   * GET on the build's `betaGroups` relationship answers 403
  #     FORBIDDEN_ERROR ("only CREATE, DELETE"), so there is no way to ask which
  #     groups the build is already in; a 409 on the assign call means it is in
  #     that group already.
  #   * `POST /v1/betaGroups/{id}/relationships/builds` now answers 404 "There
  #     is no resource of type 'builds' with id …" for a VALID build. The
  #     endpoint Apple still serves is the mirror:
  #     `POST /v1/builds/{id}/relationships/betaGroups`.
  #
  # Internal groups (`isInternalGroup: true`) receive every build automatically,
  # so they are read and skipped — asking to assign one is either refused (422)
  # or meaningless. A group that cannot be read fails the job.
  group_ids.each do |group_id|
    group = client.get("/v1/betaGroups/#{group_id}").fetch("data")
    attributes = group.fetch("attributes", {})
    name = attributes["name"].to_s
    label = name.empty? ? "TestFlight group #{group_id}" : "TestFlight group #{group_id} (#{name})"

    if attributes["isInternalGroup"]
      puts "#{label} is an internal group; build #{build_number} is added to it automatically."
      next
    end

    if dry_run
      puts "Dry run: assign external group #{group_id}#{name.empty? ? '' : " (#{name})"} build #{build_number} " \
           "via POST /v1/builds/#{build_id}/relationships/betaGroups."
      next
    end

    begin
      client.post(
        "/v1/builds/#{build_id}/relationships/betaGroups",
        { data: [{ type: "betaGroups", id: group_id }] },
      )
      puts "Assigned build #{build_number} to #{label}."
    rescue AppStoreConnectError => error
      if error.status == 409
        puts "Build #{build_number} is already assigned to #{label}."
      else
        raise
      end
    end
  end

  summary_lines << "**Processing:** `VALID`"
  summary_lines << "**Groups:** #{group_ids.join(', ')}"
  summary_lines << "**Dry run:** no group was assigned" if dry_run
rescue ReleaseConfigError => error
  puts "::error::#{error.message}"
  summary_lines << "**Result:** failed — #{error.message.lines.first.strip}"
  write_summary(summary_lines, "TestFlight distribution")
  exit 1
end

write_summary(summary_lines, "TestFlight distribution")
