require 'json'
package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name         = 'autrium-monitor-react-native'
  s.version      = package['version']
  s.summary      = package['description']
  s.homepage     = 'https://github.com/muhammedshafeeque/taskflow'
  s.license      = 'UNLICENSED'
  s.author       = 'INFAZAIT'
  s.platforms    = { :ios => '13.4' }
  s.source       = { :path => '.' }
  s.source_files = 'ios/**/*.{h,m}'
  s.frameworks   = 'MetricKit'
  s.dependency 'React-Core'
end
