Pod::Spec.new do |s|
  s.name             = 'openmmp'
  s.version          = '0.1.0'
  s.summary          = 'Open-source mobile attribution.'
  s.homepage         = 'https://openmmp.io'
  s.license          = { :file => '../LICENSE' }
  s.author           = 'openMMP'
  s.source           = { :path => '.' }
  s.source_files     = 'openmmp/Sources/openmmp/**/*.swift'
  s.resource_bundles = { 'openmmp_privacy' => ['openmmp/Sources/openmmp/Resources/PrivacyInfo.xcprivacy'] }
  s.dependency 'Flutter'
  s.platform = :ios, '13.0'
  s.weak_frameworks = 'AdAttributionKit', 'AdServices', 'AppTrackingTransparency' # newer than iOS 13
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'i386' }
  s.swift_version = '5.0'
end
