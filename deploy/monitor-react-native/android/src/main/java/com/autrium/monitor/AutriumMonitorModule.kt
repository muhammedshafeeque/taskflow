package com.autrium.monitor

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import org.json.JSONObject
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

/**
 * Monitor crash reporting, native side (AUT-432).
 *
 * - Java and Kotlin crashes: an uncaught exception handler saves the report to a file before the app dies.
 * - Native crashes and ANRs: read from Android's own record of how the last runs ended (Android 11 and later).
 * - JS fatal errors: saved to a file synchronously by the JS side, so they survive the app dying.
 * Everything saved is handed to JS on the next launch, which sends it with the session it ended.
 */
class AutriumMonitorModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {
  private val prefs = ctx.getSharedPreferences("autrium_monitor", Context.MODE_PRIVATE)
  private val dir: File = File(ctx.filesDir, "autrium-monitor").apply { mkdirs() }

  init {
    installCrashHandler()
  }

  override fun getName() = "AutriumMonitor"

  private fun installCrashHandler() {
    if (handlerInstalled) return
    handlerInstalled = true
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        val sw = StringWriter()
        error.printStackTrace(PrintWriter(sw))
        val o = sessionJson()
          .put("kind", "crash")
          .put("type", error.javaClass.name)
          .put("message", (error.message ?: error.javaClass.simpleName).take(4000))
          .put("stack", sw.toString().take(16000))
          .put("thread", thread.name)
          .put("timestamp", System.currentTimeMillis())
          .put("source", "java")
        memory()?.let { o.put("freeMemoryMb", it.first) }
        write("java", o.toString())
      } catch (_: Throwable) {
        // Never get in the way of the crash itself.
      }
      previous?.uncaughtException(thread, error)
    }
  }

  private fun sessionJson(): JSONObject =
    JSONObject()
      .put("sessionId", prefs.getString("sessionId", null) ?: JSONObject.NULL)
      .put("release", prefs.getString("release", null) ?: JSONObject.NULL)
      .put("build", prefs.getString("build", null) ?: JSONObject.NULL)
      .put("userId", prefs.getString("userId", null) ?: JSONObject.NULL)

  private fun write(tag: String, json: String): Boolean =
    try {
      File(dir, "${System.currentTimeMillis()}-$tag.json").writeText(json)
      true
    } catch (_: Throwable) {
      false
    }

  /** Free and total memory in MB. */
  private fun memory(): Pair<Long, Long>? =
    try {
      val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      val info = ActivityManager.MemoryInfo()
      am.getMemoryInfo(info)
      Pair(info.availMem / (1024 * 1024), info.totalMem / (1024 * 1024))
    } catch (_: Throwable) {
      null
    }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun saveReportSync(json: String): Boolean = write("js", json)

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun memorySync(): WritableMap? {
    val m = memory() ?: return null
    return Arguments.createMap().apply {
      putDouble("freeMemoryMb", m.first.toDouble())
      putDouble("totalMemoryMb", m.second.toDouble())
    }
  }

  @ReactMethod
  fun setSession(sessionId: String, release: String, build: String, userId: String) {
    prefs.edit().putString("sessionId", sessionId).putString("release", release).putString("build", build).putString("userId", userId.ifEmpty { null }).apply()
  }

  @ReactMethod
  fun markBackground() {
    prefs.edit().putLong("backgroundAt", System.currentTimeMillis()).apply()
  }

  @ReactMethod
  fun getDeviceInfo(promise: Promise) {
    try {
      val map = Arguments.createMap()
      map.putString("model", Build.MODEL)
      map.putString("manufacturer", Build.MANUFACTURER)
      map.putString("osVersion", Build.VERSION.RELEASE)
      try {
        val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        map.putString("appVersion", pi.versionName)
        val code = if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode else @Suppress("DEPRECATION") pi.versionCode.toLong()
        map.putString("build", code.toString())
      } catch (_: Throwable) {
      }
      memory()?.let {
        map.putDouble("freeMemoryMb", it.first.toDouble())
        map.putDouble("totalMemoryMb", it.second.toDouble())
      }
      promise.resolve(map)
    } catch (e: Throwable) {
      promise.reject("device_info", e)
    }
  }

  /** Saved reports and the last runs' native crashes and ANRs, each as JSON; each is handed over once. */
  @ReactMethod
  fun takePendingReports(promise: Promise) {
    try {
      val out = Arguments.createArray()
      val javaCrashTimes = mutableListOf<Long>()
      dir.listFiles()?.sortedBy { it.name }?.forEach { f ->
        try {
          val text = f.readText()
          out.pushString(text)
          if (f.name.endsWith("-java.json")) javaCrashTimes.add(JSONObject(text).optLong("timestamp"))
        } catch (_: Throwable) {
        }
        f.delete()
      }
      exitReports(javaCrashTimes).forEach { out.pushString(it) }
      promise.resolve(out)
    } catch (e: Throwable) {
      promise.reject("pending_reports", e)
    }
  }

  private fun exitReports(javaCrashTimes: List<Long>): List<String> {
    if (Build.VERSION.SDK_INT < 30) return emptyList()
    val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    val exits = try {
      am.getHistoricalProcessExitReasons(ctx.packageName, 0, 5)
    } catch (_: Throwable) {
      return emptyList()
    }
    val seen = prefs.getLong("lastExitAt", -1L)
    val newest = exits.maxOfOrNull { it.timestamp } ?: seen
    prefs.edit().putLong("lastExitAt", maxOf(newest, seen, if (seen < 0) System.currentTimeMillis() else 0L)).apply()
    // The first run with the SDK only notes where the record stands, so older crashes aren't sent.
    if (seen < 0) return emptyList()
    val out = mutableListOf<String>()
    for (e in exits.filter { it.timestamp > seen }.sortedBy { it.timestamp }) {
      val kind = when (e.reason) {
        ApplicationExitInfo.REASON_ANR -> "anr"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "crash"
        ApplicationExitInfo.REASON_CRASH -> if (javaCrashTimes.any { kotlin.math.abs(it - e.timestamp) < 10_000 }) null else "crash"
        else -> null
      } ?: continue
      val o = sessionJson()
        .put("kind", kind)
        .put("type", when (e.reason) { ApplicationExitInfo.REASON_ANR -> "ApplicationNotResponding"; ApplicationExitInfo.REASON_CRASH_NATIVE -> "NativeCrash"; else -> "JavaCrash" })
        .put("message", (e.description ?: if (kind == "anr") "The app did not respond" else "The app crashed in native code").take(4000))
        .put("timestamp", e.timestamp)
        .put("source", "exit-info")
      if (e.reason == ApplicationExitInfo.REASON_ANR) anrTrace(e)?.let { o.put("stack", it) }
      out.add(o.toString())
    }
    return out
  }

  /** The main thread's stack from an ANR's thread dump. */
  private fun anrTrace(e: ApplicationExitInfo): String? =
    try {
      e.traceInputStream?.use { stream ->
        val text = stream.readBytes().take(256 * 1024).toByteArray().toString(Charsets.UTF_8)
        val start = text.indexOf("\"main\"")
        val main = if (start >= 0) text.substring(start).split("\n\n").first() else text
        main.take(16000)
      }
    } catch (_: Throwable) {
      null
    }

  @ReactMethod
  fun testCrash() {
    Handler(Looper.getMainLooper()).post { throw RuntimeException("Monitor test crash") }
  }

  companion object {
    @Volatile private var handlerInstalled = false
  }
}
