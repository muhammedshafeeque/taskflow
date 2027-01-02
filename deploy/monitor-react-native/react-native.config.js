// Autolinking for bare React Native and Expo development builds (AUT-432).
module.exports = {
  dependency: {
    platforms: {
      android: { sourceDir: './android', packageImportPath: 'import com.autrium.monitor.AutriumMonitorPackage;', packageInstance: 'new AutriumMonitorPackage()' },
      ios: { podspecPath: __dirname + '/autrium-monitor-react-native.podspec' },
    },
  },
};
