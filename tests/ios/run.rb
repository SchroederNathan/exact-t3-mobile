require 'tmpdir'
require 'xcodeproj'

udid, results = ARGV
abort 'Usage: ruby tests/ios/run.rb BOOTED_SIMULATOR_UDID NEW_RESULT.xcresult (install the Exact app first)' unless udid && results
success = Dir.mktmpdir('workspace-tab-tests') do |dir|
  project = Xcodeproj::Project.new(File.join(dir, 'WorkspaceTests.xcodeproj'))
  target = project.new_target(:ui_test_bundle, 'WorkspaceTests', :ios, '17.0')
  target.source_build_phase.add_file_reference(project.main_group.new_file(File.join(__dir__, 'WorkspaceTabTests.swift')))
  target.build_configurations.each do |config|
    config.build_settings.merge!('PRODUCT_BUNDLE_IDENTIFIER' => 'dev.exact.workspace.tests', 'GENERATE_INFOPLIST_FILE' => 'YES', 'SWIFT_VERSION' => '5.0', 'TEST_TARGET_NAME' => '')
  end
  project.save
  scheme = Xcodeproj::XCScheme.new
  scheme.add_build_target(target)
  scheme.add_test_target(target)
  scheme.save_as(project.path, target.name)
  system('xcodebuild', 'test', '-project', project.path.to_s, '-scheme', target.name, '-destination', "id=#{udid}", '-parallel-testing-enabled', 'NO', '-derivedDataPath', File.join(dir, 'dd'), '-resultBundlePath', File.expand_path(results))
end
exit(success ? 0 : 1)
