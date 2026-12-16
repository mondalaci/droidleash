package hu.monda.droidleash

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import androidx.core.content.ContextCompat

/** Every arriving SMS goes straight to the bridge; no storage on the phone. */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
        if (parts.isEmpty()) return

        val sender = parts[0].displayOriginatingAddress
            ?: parts[0].originatingAddress
            ?: "unknown"
        val body = parts.joinToString("") { it.messageBody ?: "" }

        val svc = Intent(context, BridgeService::class.java)
            .setAction(BridgeService.ACTION_SMS)
            .putExtra(BridgeService.EXTRA_SENDER, sender)
            .putExtra(BridgeService.EXTRA_TEXT, body)
        ContextCompat.startForegroundService(context, svc)
    }
}
