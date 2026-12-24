#!/usr/bin/env ruby
# Withdraws an in-review iOS version from App Review (SHO-730).
#
# 2.7.7 (1028) was in App Review built with the iOS 27 SDK without the UIScene
# lifecycle and traps at launch on iOS 27. Cancelling the review submission is
# the only way to stop Apple approving it while the replacement is built.
#
# Env:
#   ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY, ASC_APP_ID   (secrets)
#   APP_BUNDLE_ID  default ai.shogo.app
#   APP_VERSION    optional version string (e.g. 2.7.7); empty withdraws every
#                  active iOS review submission
#   WITHDRAW_REASON  optional note for the run summary
#
# Safe to re-run: a submission already CANCELING/COMPLETE is reported and
# skipped, and no active submission exits 0 with a message.

require_relative "lib/app-store-connect"

ACTIVE_SUBMISSION_STATES = %w[WAITING_FOR_REVIEW IN_REVIEW UNRESOLVED_ISSUES].freeze
CANCELED_SUBMISSION_STATES = %w[CANCELING COMPLETE].freeze

key_id = required_env("ASC_KEY_ID")
issuer_id = required_env("ASC_ISSUER_ID")
private_key = required_env("ASC_PRIVATE_KEY")
configured_app_id = ENV["ASC_APP_ID"].to_s
bundle_id = ENV["APP_BUNDLE_ID"].to_s
bundle_id = "ai.shogo.app" if bundle_id.empty?
version_filter = ENV["APP_VERSION"].to_s.strip
reason = ENV["WITHDRAW_REASON"].to_s.strip

client = AppStoreConnectClient.new(user_agent: "shogo-ios-withdraw-review") do
  app_store_connect_token(key_id, issuer_id, private_key)
end

def summary(lines)
  return unless ENV["GITHUB_STEP_SUMMARY"]

  File.open(ENV["GITHUB_STEP_SUMMARY"], "a") do |file|
    file.puts "## Withdraw from App Review"
    file.puts
    lines.each { |line| file.puts "- #{line}" }
  end
end

# The version string an appStoreVersion item belongs to (nil when the item is
# not a version, e.g. an in-app purchase).
def item_version_string(client, item)
  version_id = item.dig("relationships", "appStoreVersion", "data", "id")
  return nil if version_id.nil?

  client.get("/v1/appStoreVersions/#{version_id}").dig("data", "attributes", "versionString")
end

begin
  app, warnings = resolve_app_for_bundle(client, bundle_id, configured_app_id)
  warnings.each { |warning| puts "::warning::#{warning}" }
  puts "Assigned app: #{app.name} (#{app.bundle_id}, id #{app.id})"

  submissions = client
    .get("/v1/reviewSubmissions?filter[app]=#{app.id}&filter[platform]=IOS&limit=50")
    .fetch("data", [])

  active = submissions.select { |s| ACTIVE_SUBMISSION_STATES.include?(s.dig("attributes", "state")) }
  submitting = submissions.select { |s| CANCELED_SUBMISSION_STATES.include?(s.dig("attributes", "state")) }

  targets = active
  unless version_filter.empty?
    targets = active.select do |s|
      items = client.get("/v1/reviewSubmissions/#{s.fetch('id')}/items?include=appStoreVersion&limit=50").fetch("data", [])
      items.any? { |item| item_version_string(client, item) == version_filter }
    end
  end

  if targets.empty?
    puts "No active iOS review submission#{version_filter.empty? ? '' : " for version #{version_filter}"} " \
         "(#{active.length} active, #{submitting.length} already canceling/complete)."
    summary([
      "**App:** #{app.name} (`#{app.bundle_id}`)",
      "**Version:** #{version_filter.empty? ? 'any' : version_filter}",
      "**Result:** nothing to withdraw — no active review submission for it",
    ])
    # A filter that matches nothing while another version is in review is a
    # misconfigured dispatch, not success: say so instead of quietly leaving a
    # crashing version in front of the reviewer.
    if !version_filter.empty? && !active.empty?
      abort "::error::No active review submission matches version #{version_filter}; active submissions exist for other items. Re-run without a version to withdraw them."
    end
    exit 0
  end

  results = []
  targets.each do |submission|
    id = submission.fetch("id")
    state = submission.dig("attributes", "state")
    canceled = client.patch(
      "/v1/reviewSubmissions/#{id}",
      { data: { type: "reviewSubmissions", id: id, attributes: { canceled: true } } },
    ).fetch("data")
    new_state = canceled.dig("attributes", "state")
    puts "Withdrew review submission #{id} (was #{state}) → #{new_state}."
    results << "`#{id}` #{state} → #{new_state}"
  end

  summary([
    "**App:** #{app.name} (`#{app.bundle_id}`)",
    "**Version:** #{version_filter.empty? ? 'any' : version_filter}",
    "**Withdrawn:** #{results.join(', ')}",
    ("**Reason:** #{reason}" unless reason.empty?),
  ].compact)
rescue AppStoreConnectError => e
  if e.status == 403
    abort "::error::App Store Connect refused the request (HTTP 403). The ASC_KEY_ID API key needs the " \
          "App Manager or Admin role to withdraw a submission. #{e.body}"
  end
  abort "::error::#{e.message}"
rescue ReleaseConfigError => e
  abort "::error::#{e.message}"
end
