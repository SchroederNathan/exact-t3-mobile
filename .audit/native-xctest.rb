require 'xcodeproj'
project = Xcodeproj::Project.new(File.join(ARGV.fetch(0), 'TabQA.xcodeproj'))
target = project.new_target(:ui_test_bundle, 'TabQA', :ios, '17.0')
source = project.main_group.new_file(File.expand_path('NativeTabTests.swift', __dir__))
target.source_build_phase.add_file_reference(source)
target.build_configurations.each do |configuration|
  configuration.build_settings.merge!('PRODUCT_BUNDLE_IDENTIFIER' => 'dev.exact.tabqa.tests', 'GENERATE_INFOPLIST_FILE' => 'YES', 'SWIFT_VERSION' => '5.0', 'TEST_TARGET_NAME' => '')
end
project.save
scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(target)
scheme.add_test_target(target)
scheme.save_as(project.path, 'TabQA')
