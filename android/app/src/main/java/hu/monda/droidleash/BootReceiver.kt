package hu.monda.droidleash

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Bring the bridge back up after a reboot or an app update. Without this the phone
 * only reconnects when someone opens the app, and the desktop waits forever.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED &&
            intent.action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) return
        if (!Prefs(context).configured()) return
        BridgeService.start(context)
    }
}
