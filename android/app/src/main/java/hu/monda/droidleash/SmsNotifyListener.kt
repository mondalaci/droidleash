package hu.monda.droidleash

import android.app.Notification
import android.app.NotificationManager
import android.app.Person
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.util.ArrayDeque

/**
 * Tells the bridge what the phone's SMS app actually surfaced. The default SMS app
 * receives SMS_DELIVER and decides whether a message is spam; blocked spam never gets a
 * notification, while ordinary SMS does. The SMS_RECEIVED broadcast reaches us in both
 * cases, so the bridge holds each message until the SMS app notifies and drops it when
 * no notification follows.
 */
class SmsNotifyListener : NotificationListenerService() {

    data class Seen(val at: Long, val pkg: String, val texts: List<String>)

    override fun onListenerConnected() {
        super.onListenerConnected()
        connected = true
    }

    override fun onListenerDisconnected() {
        connected = false
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val pkg = sbn?.packageName ?: return
        val texts = notificationTexts(sbn.notification?.extras)
        val seen = Seen(System.currentTimeMillis(), pkg, texts)
        synchronized(recent) {
            recent.addLast(seen)
            while (recent.size > MAX_RECENT) recent.removeFirst()
        }
        BridgeService.onSmsNotification(pkg, texts)
    }

    companion object {
        private const val MAX_RECENT = 64
        private val recent = ArrayDeque<Seen>()

        @Volatile var connected = false
            private set

        fun isAccessGranted(context: Context): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                val nm = context.getSystemService(NotificationManager::class.java) ?: return false
                return nm.isNotificationListenerAccessGranted(
                    ComponentName(context, SmsNotifyListener::class.java))
            }
            val enabled = Settings.Secure.getString(
                context.contentResolver, "enabled_notification_listeners") ?: return false
            return enabled.split(':').any { flat ->
                val c = ComponentName.unflattenFromString(flat) ?: return@any false
                c.packageName == context.packageName &&
                    c.className == SmsNotifyListener::class.java.name
            }
        }

        fun recentFor(pkg: String, since: Long): List<List<String>> = synchronized(recent) {
            recent.filter { it.pkg == pkg && it.at >= since }.map { it.texts }
        }

        fun notificationTexts(extras: Bundle?): List<String> {
            if (extras == null) return emptyList()
            val out = mutableListOf<String>()
            fun add(v: Any?) {
                when (v) {
                    is CharSequence -> out.add(v.toString())
                    is Array<*> -> v.forEach { add(it) }
                }
            }
            add(extras.getCharSequence(Notification.EXTRA_TITLE))
            add(extras.getCharSequence(Notification.EXTRA_TEXT))
            add(extras.getCharSequence(Notification.EXTRA_BIG_TEXT))
            add(extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
            add(extras.getCharSequence(Notification.EXTRA_INFO_TEXT))
            add(extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT))
            extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.forEach { add(it) }
            @Suppress("DEPRECATION")
            extras.getParcelableArray(Notification.EXTRA_MESSAGES)?.forEach { item ->
                val b = item as? Bundle ?: return@forEach
                add(b.getCharSequence("text"))
                add(b.getCharSequence("sender"))
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    val person = b.getParcelable("sender_person", Person::class.java)
                    person?.name?.let { add(it) }
                }
            }
            return out
        }

        private fun normalize(s: String) = s.replace(Regex("\\s+"), " ").trim()

        fun matches(texts: List<String>, sender: String, body: String): Boolean {
            if (texts.isEmpty()) return false
            val joined = normalize(texts.joinToString("\n"))
            val bodyNorm = normalize(body)
            if (bodyNorm.isNotEmpty()) {
                if (joined.contains(bodyNorm)) return true
                if (bodyNorm.length >= 24 && joined.contains(bodyNorm.take(60))) return true
            }
            // Notification text can be shortened; fall back to the sender when the
            // message body is too short to be distinctive on its own.
            if (bodyNorm.length < 24) {
                val digits = sender.filter { it.isDigit() }.takeLast(9)
                if (digits.length >= 5 &&
                    texts.joinToString(" ").filter { it.isDigit() }.contains(digits)) return true
            }
            return false
        }
    }
}
