# Monitor crash reporting for React Native and Expo

This package sends a React Native app's crashes to Monitor (AUT-432):

| What | How | Needs the native part |
|---|---|---|
| JS fatal errors | `ErrorUtils` global handler, saved on the device and sent on the next launch | No (but survives the app dying only with it, or with `storage`) |
| Unhandled promise rejections | Hermes rejection tracker | No |
| JS thread blocked for 5 s or more | A timer that ran late while the app was in front (not fatal) | No |
| Java and Kotlin crashes (Android) | Uncaught exception handler | Yes |
| Native crashes and ANRs (Android 11+) | Android's record of how the last runs ended; ANRs include the main thread's stack | Yes |
| Objective-C exceptions (iOS) | Uncaught exception handler | Yes |
| Native crashes and hangs (iOS 14+) | MetricKit diagnostics, which iOS hands over on a later launch | Yes |

Each report carries the device model, OS version, app version and build, free memory, the last 30 breadcrumbs
and the session it ended. The app also sends a session when it starts, and again when it comes back after 30
minutes in the background. Monitor's **Mobile crashes** page then shows crash-free sessions and users per release
and the top crashes by device and OS.

## 1. Get a key

In Monitor, open the project, then **Setup**, and add an app of kind **mobile** (one per environment, for example
production and staging). Copy its key (`mntr_…`).

## 2. Add the package

The package lives in this repo at `deploy/monitor-react-native`. Copy the folder into the app (for example
`vendor/monitor-react-native`) and add it as a local dependency:

```bash
npm install ./vendor/monitor-react-native
npm install @react-native-async-storage/async-storage   # so reports survive the app dying without the native part
```

## 3. Start it first thing

In `index.js` (bare React Native) or the root layout (Expo Router), before anything else runs:

```js
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as monitor from 'autrium-monitor-react-native';

monitor.init({
  url: 'https://your-server.example.com',
  key: 'mntr_…',
  storage: AsyncStorage,
  // release and build default to the app's own version and build number when the native part is there.
});

// When someone signs in, so crash-free users counts people rather than installs:
monitor.setUser(user.id);

// Optional: screen names as breadcrumbs, from React Navigation's state listener.
monitor.trackScreen(routeName);

// Errors you catch yourself:
monitor.captureException(error);
```

Keep the key out of the repo where you can (for example in `app.config.js` from an environment variable).

## Bare React Native

Autolinking picks up the native part. After installing:

```bash
cd ios && pod install && cd ..
```

Rebuild the app (`npx react-native run-android`, `run-ios`, or your release build). Nothing else is needed: the
Android part registers itself through `react-native.config.js`, and the iOS part through its podspec. On iOS,
MetricKit only delivers reports for apps installed from TestFlight or the App Store.

## Expo

- **Development builds and EAS builds** (recommended): the native part is linked when the app is built. Run
  `npx expo prebuild` (or let EAS do it) and build as usual. No config plugin is needed.
- **Expo Go** can't load native code, so only JS errors, promise rejections and blocked-thread reports are sent.
  Pass the device and app details yourself:

```js
import * as Device from 'expo-device';
import * as Application from 'expo-application';

monitor.init({
  url, key, storage: AsyncStorage,
  release: Application.nativeApplicationVersion,
  build: Application.nativeBuildVersion,
  deviceInfo: {
    model: Device.modelName,
    manufacturer: Device.manufacturer,
    osVersion: Device.osVersion,
    totalMemoryMb: Device.totalMemory ? Math.round(Device.totalMemory / 1048576) : undefined,
  },
});
```

## Test it

- JS crash: `throw new Error('Monitor test')` from a button in a release build. Open the app again; the crash is
  sent on that launch.
- Native crash: `monitor.testNativeCrash()`, then open the app again.
- In a debug build, React Native shows the red screen instead of closing, and the crash is sent right away.

## Options

| Option | Default | What it does |
|---|---|---|
| `url`, `key` | required | Where to send and the app's key |
| `release`, `build` | the app's version and build number | Groups crash-free figures by release |
| `storage` | none | AsyncStorage or any `getItem`/`setItem`/`removeItem` object, to keep reports until they're sent |
| `userId` | none | Same as calling `setUser` |
| `deviceInfo` | from the native part | For Expo Go |
| `jsBlockedMs` | 5000 | Reports the JS thread blocked longer than this; 0 turns it off |
| `promiseRejections` | true | Reports unhandled promise rejections (Hermes) |

## What is sent

To `POST /api/monitor/ingest/sessions` and `/api/monitor/ingest/errors` with the `X-Monitor-Key` header. Sessions:
`sessionId`, `userId` or an install id, `release`, `build`, `device` (`model`, `manufacturer`, `os`, `osVersion`,
`freeMemoryMb`, `totalMemoryMb`). Errors add `kind` (`crash`, `anr` or `unhandled`), `fatal`, `type`, `message`,
`stack`, `breadcrumbs` and `timestamp` (when it happened). Other apps, such as Flutter or native apps, can send the
same fields.
