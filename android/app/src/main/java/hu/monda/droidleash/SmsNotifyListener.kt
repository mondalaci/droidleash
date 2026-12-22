package hu.monda.droidleash

import android.app.Notification
import android.app.NotificationManager
import android.app.Person
import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.ContactsContract
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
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
        instance = this
        BridgeService.onNotificationsAvailable()
    }

    override fun onListenerDisconnected() {
        connected = false
        instance = null
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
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

    /**
     * Dismiss missed-call notifications on the phone for calls read on the desktop.
     * When senders are given, only notifications naming one of those numbers or their
     * contacts are closed; with none, every missed-call notification is closed.
     */
    private fun closeMissedNotifications(senders: List<String>): Int {
        val active = try { activeNotifications } catch (e: Exception) {
            Log.w(TAG, "cannot read active notifications: ${e.message}")
            return 0
        } ?: return 0
        val missed = active.filter { isMissedCallNotification(it) }
        if (missed.isEmpty()) return 0
        if (senders.isEmpty()) {
            for (sbn in missed) cancelNotification(sbn.key)
            return missed.size
        }
        val digits = senders.map { it.filter(Char::isDigit) }
            .filter { it.length >= 5 }
            .map { it.takeLast(9) }
            .toSet()
        val names = senders.flatMap { sender ->
            listOfNotNull(sender.takeIf { !it.any(Char::isDigit) }, contactNameFor(sender))
        }.map { normalize(it).lowercase() }.filter { it.isNotEmpty() }.toSet()
        var closed = 0
        for (sbn in missed) {
            if (matchesCaller(sbn, digits, names)) {
                cancelNotification(sbn.key)
                closed++
            }
        }
        // one missed call read and one missed notification showing: unambiguous even
        // when the notification names a contact the lookup did not resolve
        if (closed == 0 && missed.size == 1) {
            cancelNotification(missed[0].key)
            closed = 1
        }
        return closed
    }

    private fun isMissedCallNotification(sbn: StatusBarNotification): Boolean {
        val pkg = sbn.packageName ?: return false
        val dialer = pkg.contains("dialer") ||
            pkg == "com.android.server.telecom" || pkg == "com.android.phone"
        if (!dialer) return false
        val channel = sbn.notification?.channelId ?: ""
        if (channel.contains("missed", ignoreCase = true)) return true
        val blob = notificationBlob(sbn).lowercase()
        return blob.contains("missed") || blob.contains("nem fogadott") ||
            blob.contains("kihagyott")
    }

    private fun matchesCaller(
        sbn: StatusBarNotification,
        digits: Set<String>,
        names: Set<String>,
    ): Boolean {
        val blob = notificationBlob(sbn).lowercase()
        val blobDigits = blob.filter(Char::isDigit)
        if (digits.any { blobDigits.contains(it) }) return true
        return names.any { blob.contains(it) }
    }

    private fun notificationBlob(sbn: StatusBarNotification): String {
        val extras = sbn.notification?.extras
        val parts = mutableListOf<String>()
        parts.addAll(notificationTexts(extras))
        @Suppress("DEPRECATION")
        extras?.getParcelableArray(Notification.EXTRA_PEOPLE)?.forEach { item ->
            when (item) {
                is CharSequence -> parts.add(item.toString())
                is Bundle -> {
                    item.getCharSequence("name")?.let { parts.add(it.toString()) }
                    item.getCharSequence("uri")?.let { parts.add(it.toString()) }
                }
            }
        }
        @Suppress("DEPRECATION")
        extras?.getParcelableArrayList<Person>(Notification.EXTRA_PEOPLE_LIST)?.forEach { person ->
            person.name?.let { parts.add(it.toString()) }
            person.uri?.let { parts.add(it) }
        }
        return parts.joinToString("\n")
    }

    private fun contactNameFor(number: String): String? {
        if (number.any(Char::isDigit).not()) return null
        return try {
            val uri = Uri.withAppendedPath(
                ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number))
            contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME),
                null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        } catch (e: Exception) {
            null
        }
    }

    companion object {
        private const val MAX_RECENT = 64
        private const val TAG = "Droidleash"
        private val recent = ArrayDeque<Seen>()

        @Volatile private var instance: SmsNotifyListener? = null

        @Volatile var connected = false
            private set

        /** Close the phone's missed-call notifications for calls read on the desktop. */
        fun dismissMissedCalls(context: Context, senders: List<String>): Int {
            val svc = instance
            if (svc == null) {
                if (isAccessGranted(context)) {
                    try {
                        requestRebind(ComponentName(context, SmsNotifyListener::class.java))
                    } catch (e: Exception) { /* next call once connected */ }
                }
                return 0
            }
            return try {
                svc.closeMissedNotifications(senders)
            } catch (e: Exception) {
                Log.w(TAG, "dismissing missed calls failed: ${e.message}")
                0
            }
        }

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

        /**
         * Notifications the SMS app is still showing. An SMS can arrive while the listener
         * was not bound (or its callback was missed), so the live callback is not the only
         * proof that the SMS app surfaced a message.
         */
        fun activeFor(pkg: String): List<List<String>> {
            val svc = instance ?: return emptyList()
            return try {
                svc.activeNotifications
                    .filter { it.packageName == pkg }
                    .map { notificationTexts(it.notification?.extras) }
            } catch (e: Exception) {
                Log.w(TAG, "cannot read active notifications: ${e.message}")
                emptyList()
            }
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
