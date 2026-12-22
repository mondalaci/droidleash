package hu.monda.droidleash

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.telecom.TelecomManager
import android.util.Log
import android.provider.CallLog
import android.provider.Telephony
import android.service.notification.NotificationListenerService
import android.telephony.PhoneStateListener
import android.telephony.SmsManager
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Keeps one WebSocket to the desktop, ships SMS and missed calls over it,
 * and executes what the desktop asks: send an SMS, place a call.
 */
class BridgeService : Service() {

    companion object {
        const val ACTION_START = "hu.monda.droidleash.START"
        const val ACTION_RECONNECT = "hu.monda.droidleash.RECONNECT"
        const val ACTION_STOP = "hu.monda.droidleash.STOP"
        const val ACTION_SMS = "hu.monda.droidleash.SMS"
        const val ACTION_MISSED = "hu.monda.droidleash.MISSED"
        const val EXTRA_SENDER = "sender"
        const val EXTRA_TEXT = "text"

        const val CHANNEL = "bridge"
        private const val TAG = "Droidleash"
        private const val MONITOR_MS = 5_000L
        private const val HEARTBEAT_MS = 20_000L
        private const val STALE_AFTER_MS = 55_000L
        private const val CONNECT_STALL_MS = 20_000L
        private const val SMS_RECENT_MS = 60_000L
        private const val SMS_NOTIFY_WAIT_MS = 8_000L
        private const val SMS_PENDING_TTL_MS = 120_000L

        @Volatile var status: String = "stopped"
            private set

        @Volatile private var instance: BridgeService? = null

        /** Called by [SmsNotifyListener] when the default SMS app posts a notification. */
        fun onSmsNotification(pkg: String, texts: List<String>) {
            val svc = instance ?: return
            svc.onMain { svc.handleSmsNotification(pkg, texts) }
        }

        /** Called when notification access binds, so pending SMS can see existing notifications. */
        fun onNotificationsAvailable() {
            val svc = instance ?: return
            svc.onMain { svc.checkPendingSms() }
        }

        fun start(context: Context) {
            val intent = Intent(context, BridgeService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(context, intent)
        }

        /** Drop the current socket and try again now, even if the address or token changed. */
        fun reconnect(context: Context) {
            val intent = Intent(context, BridgeService::class.java).setAction(ACTION_RECONNECT)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.startService(Intent(context, BridgeService::class.java).setAction(ACTION_STOP))
        }
    }

    private lateinit var prefs: Prefs
    private lateinit var telephony: TelephonyManager
    private val handler = Handler(Looper.getMainLooper())
    private var client: OkHttpClient = OkHttpClient()
    private val pending = ArrayDeque<String>()
    private val pendingSms = mutableListOf<PendingSms>()

    private data class PendingSms(
        val sender: String,
        val text: String,
        val ts: Long,
        var check: Runnable? = null,
        var expiry: Runnable? = null,
    )

    @Volatile private var socket: WebSocket? = null
    @Volatile private var connected = false
    private var backoff = 1000L
    private var stopping = false
    private var reconnectScheduled = false
    private var attemptStartedAt = 0L
    private var lastSeen = 0L
    private var lastPingSent = 0L
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val reconnectTask = Runnable {
        reconnectScheduled = false
        if (!stopping && socket == null) connect()
    }

    /**
     * OkHttp callbacks arrive on its own threads and ConnectivityManager on another; all
     * service state lives on the main thread, so every state change goes through here.
     */
    private fun onMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else handler.post(block)
    }

    /**
     * Safety net for the states a callback should have ended but did not: a dead socket
     * that never failed, a connect attempt that never timed out, or a retry task that was
     * lost. Without this the service can sit in "offline" forever until someone opens it.
     */
    private val monitorTask = object : Runnable {
        override fun run() {
            if (stopping) return
            val now = SystemClock.elapsedRealtime()
            if (connected) {
                val ws = socket
                if (ws == null) {
                    connected = false
                } else if (now - lastSeen > STALE_AFTER_MS) {
                    Log.w(TAG, "socket silent for ${now - lastSeen}ms, reconnecting")
                    socket = null
                    connected = false
                    attemptStartedAt = 0L
                    ws.cancel()
                    backoff = 1000L
                    scheduleReconnect()
                } else if (now - lastPingSent >= HEARTBEAT_MS) {
                    lastPingSent = now
                    ws.send(JSONObject().put("t", "ping").toString())
                }
            } else {
                val ws = socket
                if (ws == null) {
                    // nothing is in flight and nothing is scheduled that we trust: try now
                    handler.removeCallbacks(reconnectTask)
                    reconnectScheduled = false
                    backoff = 1000L
                    connect()
                } else if (attemptStartedAt > 0 && now - attemptStartedAt > CONNECT_STALL_MS) {
                    Log.w(TAG, "connect attempt stalled, retrying")
                    socket = null
                    attemptStartedAt = 0L
                    ws.cancel()
                    backoff = 1000L
                    scheduleReconnect()
                }
            }
            handler.postDelayed(this, MONITOR_MS)
        }
    }

    // call state
    private var ringing = false
    private var offhook = false
    private var missedCeilingAfter = -1L
    private var missedCeiling = -1L

    override fun onCreate() {
        super.onCreate()
        instance = this
        prefs = Prefs(this)
        createChannel()
        startForeground(1, notification("starting"))
        if (prefs.configured()) connect()
        registerCallListener()
        registerNetworkCallback()
        handler.postDelayed(monitorTask, MONITOR_MS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopping = true
                handler.removeCallbacks(reconnectTask)
                handler.removeCallbacks(monitorTask)
                reconnectScheduled = false
                socket?.close(1000, "stopped")
                socket = null
                connected = false
                status = "stopped"
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_SMS -> {
                val sender = intent.getStringExtra(EXTRA_SENDER) ?: return START_STICKY
                val text = intent.getStringExtra(EXTRA_TEXT) ?: ""
                onSmsArrived(sender, text)
            }
            ACTION_MISSED -> {
                val sender = intent.getStringExtra(EXTRA_SENDER) ?: "unknown"
                emit(JSONObject().put("t", "missed-call").put("sender", sender)
                    .put("ts", System.currentTimeMillis()))
            }
            // opening the app is also how a stalled socket is nudged: start is not a no-op
            // while a stale socket is still sitting in the slot
            ACTION_START -> {
                if (stopping) return START_STICKY
                if (socket == null) connect() else if (!connected) reconnectNow()
            }
            // Save & connect: drop whatever stale socket we still hold and try immediately
            // rather than sitting out a long backoff, with the new address/token loaded
            ACTION_RECONNECT -> reconnectNow()
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    // ---------------------------------------------------------------- socket

    /**
     * Android picks a default network per app, and it is not always Wi-Fi: with mobile
     * data up, a private address is unroutable and connect() just times out. Bind the
     * socket to the LAN interface instead of trusting the default.
     */
    private fun lanClient(): OkHttpClient {
        val cm = getSystemService(ConnectivityManager::class.java)
        if (cm != null) {
            val lan = cm.allNetworks.firstOrNull { n ->
                val caps = cm.getNetworkCapabilities(n) ?: return@firstOrNull false
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            }
            if (lan != null) {
                Log.i(TAG, "using network ${lan} for the LAN socket")
                return OkHttpClient.Builder()
                    .socketFactory(lan.socketFactory)
                    .pingInterval(20, TimeUnit.SECONDS)
                    .build()
            }
            Log.w(TAG, "no Wi-Fi/Ethernet network found, using the default route")
        }
        return OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()
    }

    private fun reconnectNow() {
        if (stopping || !prefs.configured()) return
        handler.removeCallbacks(reconnectTask)
        reconnectScheduled = false
        backoff = 1000L
        val old = socket
        socket = null
        connected = false
        attemptStartedAt = 0L
        lastSeen = 0L
        old?.close(1000, "reconnecting")
        connect()
    }

    private fun connect() {
        if (stopping || !prefs.configured()) return
        if (socket != null) return
        client = lanClient()
        val url = "ws://${prefs.host}:${prefs.port}/"
        status = "connecting to ${prefs.host}:${prefs.port}"
        Log.i(TAG, "connecting to $url")
        updateNotification()
        val request = Request.Builder().url(url).build()
        val ws = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                onMain {
                    if (socket !== webSocket) { webSocket.cancel(); return@onMain }
                    Log.i(TAG, "socket open")
                    webSocket.send(JSONObject()
                        .put("t", "hello")
                        .put("token", prefs.token)
                        .put("name", Build.MODEL)
                        .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
                        .toString())
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                onMain {
                    if (socket !== webSocket) return@onMain
                    lastSeen = SystemClock.elapsedRealtime()
                    handleMessage(text)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                onMain {
                    if (socket !== webSocket) return@onMain
                    Log.w(TAG, "socket failed: ${t.message}", t)
                    connected = false
                    socket = null
                    attemptStartedAt = 0L
                    lastSeen = 0L
                    status = "offline: ${t.message ?: t::class.java.simpleName}"
                    updateNotification()
                    scheduleReconnect()
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                onMain {
                    if (socket !== webSocket) return@onMain
                    connected = false
                    socket = null
                    attemptStartedAt = 0L
                    lastSeen = 0L
                    status = if (stopping) "stopped" else "closed: $reason"
                    updateNotification()
                    if (!stopping) scheduleReconnect()
                }
            }
        })
        socket = ws
        attemptStartedAt = SystemClock.elapsedRealtime()
    }

    private fun scheduleReconnect() {
        if (stopping || reconnectScheduled) return
        val delay = backoff
        backoff = (backoff * 2).coerceAtMost(5_000L)
        reconnectScheduled = true
        handler.postDelayed(reconnectTask, delay)
    }

    /** A Wi-Fi network came back: no reason to wait out the retry timer. */
    private fun registerNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                onMain {
                    Log.i(TAG, "LAN network available: $network")
                    if (!connected) reconnectNow()
                }
            }

            override fun onLost(network: Network) {
                onMain {
                    Log.i(TAG, "LAN network lost: $network")
                    if (connected) {
                        // mark offline before cancelling so a returning network reconnects at once
                        connected = false
                        val ws = socket
                        socket = null
                        attemptStartedAt = 0L
                        lastSeen = 0L
                        ws?.cancel()
                        backoff = 1000L
                        scheduleReconnect()
                    } else if (socket != null) {
                        // a connect attempt on the network that just went away
                        val ws = socket
                        socket = null
                        attemptStartedAt = 0L
                        ws?.cancel()
                        backoff = 1000L
                        scheduleReconnect()
                    }
                }
            }
        }
        try {
            cm.registerNetworkCallback(
                NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .build(),
                cb
            )
            networkCallback = cb
        } catch (e: Exception) {
            Log.w(TAG, "network callback not registered: ${e.message}")
        }
    }

    private fun handleMessage(text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        when (msg.optString("t")) {
            "hello-ok" -> {
                Log.i(TAG, "authenticated")
                connected = true
                backoff = 1000L
                attemptStartedAt = 0L
                val now = SystemClock.elapsedRealtime()
                lastSeen = now
                lastPingSent = now
                handler.removeCallbacks(reconnectTask)
                reconnectScheduled = false
                status = "connected to ${prefs.host}:${prefs.port}"
                updateNotification()
                flushPending()
                sendContacts()
                syncMissedCalls()
            }
            "send-sms" -> sendSms(msg.optString("to"), msg.optString("text"))
            "call" -> placeCall(msg.optString("number"))
            "sync-contacts" -> sendContacts()
            "sync-missed" -> syncMissedCalls()
            "missed-dismiss" -> dismissMissedCalls(msg)
            "missed-ack" -> {
                val id = msg.optLong("call_id", -1L)
                var next = maxOf(prefs.missedCursor, id)
                // on the first sync skip older already-seen entries beyond the recovered ones
                if (missedCeilingAfter >= 0 && id >= missedCeilingAfter) {
                    next = maxOf(next, missedCeiling)
                }
                if (next > prefs.missedCursor) prefs.missedCursor = next
            }
            "pong" -> {}
        }
    }

    // ---------------------------------------------------------------- incoming SMS

    /**
     * The raw SMS_RECEIVED broadcast reaches us even for messages the phone's SMS app
     * files away as spam. Wait briefly for the SMS app's notification before forwarding:
     * a message that is shown gets forwarded at once, one that is never shown is dropped.
     */
    private fun onSmsArrived(sender: String, text: String) {
        val now = System.currentTimeMillis()
        if (!SmsNotifyListener.isAccessGranted(this)) {
            emitSms(sender, text, now)
            return
        }
        val smsPkg = Telephony.Sms.getDefaultSmsPackage(this)
        if (smsPkg == null) {
            emitSms(sender, text, now)
            return
        }
        if (!SmsNotifyListener.connected) {
            NotificationListenerService.requestRebind(
                ComponentName(this, SmsNotifyListener::class.java))
        }
        // a notification can win the race against this broadcast, and an unread
        // notification may have been posted before the listener callback arrived
        for (texts in SmsNotifyListener.recentFor(smsPkg, now - SMS_RECENT_MS)) {
            if (SmsNotifyListener.matches(texts, sender, text)) {
                emitSms(sender, text, now)
                return
            }
        }
        if (activeMatches(smsPkg, sender, text)) {
            emitSms(sender, text, now)
            return
        }
        val entry = PendingSms(sender, text, now)
        val check = Runnable {
            if (pendingSms.contains(entry) && activeMatches(smsPkg, entry.sender, entry.text)) {
                confirmSms(entry)
            }
        }
        val expiry = Runnable {
            if (!pendingSms.contains(entry)) return@Runnable
            if (activeMatches(smsPkg, entry.sender, entry.text)) {
                confirmSms(entry)
            } else if (pendingSms.remove(entry)) {
                entry.check?.let { handler.removeCallbacks(it) }
                Log.i(TAG, "SMS from $sender not shown by SMS app; dropping as blocked/spam")
            }
        }
        entry.check = check
        entry.expiry = expiry
        pendingSms.add(entry)
        handler.postDelayed(check, SMS_NOTIFY_WAIT_MS)
        handler.postDelayed(expiry, SMS_PENDING_TTL_MS)
    }

    private fun handleSmsNotification(pkg: String, texts: List<String>) {
        val smsPkg = Telephony.Sms.getDefaultSmsPackage(this) ?: return
        if (pkg != smsPkg) return
        for (entry in pendingSms.toList()) {
            if (!SmsNotifyListener.matches(texts, entry.sender, entry.text)) continue
            confirmSms(entry)
        }
    }

    private fun checkPendingSms() {
        val smsPkg = Telephony.Sms.getDefaultSmsPackage(this) ?: return
        for (entry in pendingSms.toList()) {
            if (activeMatches(smsPkg, entry.sender, entry.text)) confirmSms(entry)
        }
    }

    private fun activeMatches(smsPkg: String, sender: String, text: String): Boolean =
        SmsNotifyListener.activeFor(smsPkg).any { SmsNotifyListener.matches(it, sender, text) }

    private fun confirmSms(entry: PendingSms) {
        if (!pendingSms.remove(entry)) return
        entry.check?.let { handler.removeCallbacks(it) }
        entry.expiry?.let { handler.removeCallbacks(it) }
        emitSms(entry.sender, entry.text, entry.ts)
    }

    private fun emitSms(sender: String, text: String, ts: Long) {
        emit(JSONObject().put("t", "sms").put("sender", sender).put("text", text).put("ts", ts))
    }

    private fun emit(payload: JSONObject) {
        val text = payload.toString()
        onMain {
            val ws = socket
            if (connected && ws != null) {
                if (ws.send(text)) return@onMain
                // socket looked open but refused the frame: drop it and queue the message
                Log.w(TAG, "send failed, reconnecting")
                socket = null
                connected = false
                attemptStartedAt = 0L
                lastSeen = 0L
                ws.cancel()
                backoff = 1000L
                scheduleReconnect()
            }
            if (pending.size > 100) pending.removeFirst()
            pending.addLast(text)
            // a connect attempt already in flight will either authenticate or schedule its own retry
            if (socket == null) scheduleReconnect()
        }
    }

    private fun flushPending() {
        val ws = socket ?: return
        while (pending.isNotEmpty()) {
            val text = pending.removeFirst()
            if (!ws.send(text)) {
                pending.addFirst(text)
                return
            }
        }
    }

    // ---------------------------------------------------------------- phone book

    /**
     * Read the phone book off the main thread and hand it over. Called on connect and
     * whenever the desktop asks, so a newly granted permission needs no reconnect.
     */
    private fun sendContacts() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CONTACTS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            emit(JSONObject().put("t", "contacts").put("list", JSONArray())
                .put("error", "READ_CONTACTS not granted"))
            return
        }
        Thread {
            val list = Contacts.load(this)
            Log.i(TAG, "phone book: ${list.length()} contacts")
            onMain {
                status = "connected to ${prefs.host}:${prefs.port} · ${list.length()} contacts"
                updateNotification()
                emit(JSONObject().put("t", "contacts").put("list", list))
            }
        }.start()
    }

    // ---------------------------------------------------------------- actions

    private fun sendSms(to: String, text: String) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.SEND_SMS)
            != PackageManager.PERMISSION_GRANTED) {
            status = "cannot send SMS: permission denied"
            updateNotification()
            return
        }
        val sms = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            getSystemService(SmsManager::class.java)
        } else {
            @Suppress("DEPRECATION") SmsManager.getDefault()
        } ?: return
        val parts = sms.divideMessage(text)
        if (parts.size <= 1) sms.sendTextMessage(to, null, text, null, null)
        else sms.sendMultipartTextMessage(to, null, parts, null, null)
    }

    private fun placeCall(number: String) {
        if (number.isEmpty()) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE)
            != PackageManager.PERMISSION_GRANTED) {
            status = "cannot call: permission denied"
            updateNotification()
            return
        }
        val uri = Uri.fromParts("tel", number, null)
        // ACTION_CALL from a service is aborted by the background-activity-launch rules
        // ("Abort background activity starts"), so the call goes through Telecom instead:
        // it is the system's job to raise the dialer, and it needs no activity of ours.
        wakeScreen()
        try {
            getSystemService(TelecomManager::class.java)?.placeCall(uri, Bundle())
            Log.i(TAG, "call placed -> $number")
        } catch (e: Exception) {
            Log.w(TAG, "placeCall failed (${e.message}), opening the dialer instead")
            try {
                startActivity(Intent(Intent.ACTION_DIAL, uri)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e2: Exception) {
                status = "cannot call: ${e2.message}"
                updateNotification()
            }
        }
    }

    /**
     * Turn the display on before the call goes out. The dialer has turnScreenOn on its
     * in-call activity, but that only takes effect once its activity resumes — and an
     * activity that resumes into a dark screen is paused ("sleep") and recreated before
     * it draws. On a locked, sleeping phone the in-call UI can therefore take several
     * seconds to appear, and a short call ends before it is ever seen. With the display
     * already on, the dialer comes up over the keyguard at once, contact photo and all.
     */
    private fun wakeScreen() {
        val pm = getSystemService(PowerManager::class.java) ?: return
        if (pm.isInteractive) return
        @Suppress("DEPRECATION")
        val lock = pm.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP,
            "droidleash:call"
        )
        // the timeout is a safety net: the in-call UI keeps the display on after this
        lock.acquire(10_000L)
        Log.i(TAG, "screen woken for the call")
    }

    // ---------------------------------------------------------------- calls

    private fun registerCallListener() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE)
            != PackageManager.PERMISSION_GRANTED) return
        telephony = getSystemService(TelephonyManager::class.java) ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            telephony.registerTelephonyCallback(
                ContextCompat.getMainExecutor(this),
                object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) = handleCallState(state)
                })
        } else {
            @Suppress("DEPRECATION")
            telephony.listen(object : PhoneStateListener() {
                @Deprecated("Deprecated in Java")
                override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                    handleCallState(state)
                }
            }, PhoneStateListener.LISTEN_CALL_STATE)
        }
    }

    private fun handleCallState(state: Int) {
        when (state) {
            TelephonyManager.CALL_STATE_RINGING -> {
                ringing = true
                offhook = false
            }
            TelephonyManager.CALL_STATE_OFFHOOK -> offhook = true
            TelephonyManager.CALL_STATE_IDLE -> {
                if (ringing && !offhook) {
                    val granted = ContextCompat.checkSelfPermission(
                        this, Manifest.permission.READ_CALL_LOG
                    ) == PackageManager.PERMISSION_GRANTED
                    if (granted) {
                        // the listener no longer reports numbers: catch up from the call log.
                        // the entry can land a moment after the call goes idle, so look twice.
                        syncMissedCalls()
                        handler.postDelayed({ syncMissedCalls() }, 1500)
                    } else {
                        emit(JSONObject().put("t", "missed-call")
                            .put("sender", "unknown")
                            .put("ts", System.currentTimeMillis()))
                    }
                }
                ringing = false
                offhook = false
            }
        }
    }

    /**
     * Keep the desktop's missed calls in step with the phone's call log: anything the desktop
     * has not acknowledged yet goes over first, then whatever the phone has since acknowledged.
     */
    private fun syncMissedCalls() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CALL_LOG)
            != PackageManager.PERMISSION_GRANTED
        ) return
        sendUnseenMissedCalls()
        sendSeenMissedCalls()
    }

    /**
     * Send every missed call from the phone's call log the desktop has not acknowledged.
     * The first run after installing this version recovers recent calls (last 48h) that the
     * old live-only listener may have lost while the desktop was asleep.
     */
    private fun sendUnseenMissedCalls() {
        val first = prefs.missedCursor < 0
        val now = System.currentTimeMillis()
        val selection: String
        val args: Array<String>
        if (first) {
            // only unseen missed calls are what the phone still shows as "missed";
            // older entries were already seen on the phone before the bridge existed
            selection = "${CallLog.Calls.TYPE} = ? AND ${CallLog.Calls.NEW} = 1 AND ${CallLog.Calls.DATE} >= ?"
            args = arrayOf(CallLog.Calls.MISSED_TYPE.toString(),
                (now - 48L * 60 * 60 * 1000).toString())
        } else {
            selection = "${CallLog.Calls.TYPE} = ? AND ${CallLog.Calls._ID} > ?"
            args = arrayOf(CallLog.Calls.MISSED_TYPE.toString(), prefs.missedCursor.toString())
        }
        val rows = mutableListOf<Triple<Long, String, Long>>()
        try {
            contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(CallLog.Calls._ID, CallLog.Calls.NUMBER, CallLog.Calls.DATE),
                selection, args, "${CallLog.Calls._ID} ASC"
            )?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0)
                    val number = c.getString(1)?.takeIf { it.isNotEmpty() } ?: "unknown"
                    val date = c.getLong(2).takeIf { it > 0 } ?: now
                    rows.add(Triple(id, number, date))
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "call log read failed: ${e.message}")
            return
        }
        if (rows.isEmpty()) {
            if (first) {
                // nothing recent to recover: start watching from the newest existing entry
                try {
                    contentResolver.query(
                        CallLog.Calls.CONTENT_URI,
                        arrayOf(CallLog.Calls._ID),
                        "${CallLog.Calls.TYPE} = ?",
                        arrayOf(CallLog.Calls.MISSED_TYPE.toString()),
                        "${CallLog.Calls._ID} DESC"
                    )?.use { c -> if (c.moveToFirst()) prefs.missedCursor = c.getLong(0) }
                } catch (e: Exception) { /* retry next sync */ }
            }
            return
        }
        if (first) {
            // once the recovered entries are acknowledged, jump past any older missed entries
            // left in the log so the next sync does not replay them
            try {
                contentResolver.query(
                    CallLog.Calls.CONTENT_URI,
                    arrayOf(CallLog.Calls._ID),
                    "${CallLog.Calls.TYPE} = ?",
                    arrayOf(CallLog.Calls.MISSED_TYPE.toString()),
                    "${CallLog.Calls._ID} DESC"
                )?.use { c -> if (c.moveToFirst()) {
                    missedCeiling = c.getLong(0)
                    missedCeilingAfter = rows.last().first
                } }
            } catch (e: Exception) { /* ack still advances to the recovered id */ }
        }
        Log.i(TAG, "syncing ${rows.size} missed call(s)")
        for ((id, number, date) in rows) {
            emit(JSONObject().put("t", "missed-call")
                .put("sender", number)
                .put("ts", date)
                .put("call_id", id))
        }
    }

    /**
     * The desktop read these missed calls: clear their unread mark in the phone's call log
     * and dismiss the corresponding missed-call notifications from the dialer/telecom.
     */
    private fun dismissMissedCalls(msg: JSONObject) {
        val ids = mutableListOf<Long>()
        val senders = mutableListOf<String>()
        val calls = msg.optJSONArray("calls")
        if (calls != null) {
            for (i in 0 until calls.length()) {
                val c = calls.optJSONObject(i) ?: continue
                val id = c.optLong("call_id", -1L)
                if (id >= 0) ids.add(id)
                val sender = c.optString("sender", "")
                if (sender.isNotEmpty()) senders.add(sender)
            }
        }
        // tolerate the plain id form as well
        msg.optJSONArray("call_ids")?.let { arr ->
            for (i in 0 until arr.length()) {
                val id = arr.optLong(i, -1L)
                if (id >= 0 && !ids.contains(id)) ids.add(id)
            }
        }
        if (ids.isNotEmpty()) {
            val granted = ContextCompat.checkSelfPermission(
                this, Manifest.permission.WRITE_CALL_LOG
            ) == PackageManager.PERMISSION_GRANTED
            if (granted) {
                try {
                    val selection = "${CallLog.Calls._ID} IN (${ids.joinToString(",") { "?" }})"
                    val values = ContentValues().apply { put(CallLog.Calls.NEW, 0) }
                    contentResolver.update(
                        CallLog.Calls.CONTENT_URI,
                        values,
                        selection,
                        ids.map { it.toString() }.toTypedArray()
                    )
                } catch (e: Exception) {
                    Log.w(TAG, "clearing missed call log failed: ${e.message}")
                }
            } else {
                Log.w(TAG, "WRITE_CALL_LOG not granted; missed calls not cleared in call log")
            }
        }
        val closed = SmsNotifyListener.dismissMissedCalls(this, senders)
        Log.i(TAG, "missed calls dismissed: ${ids.size} call(s), $closed notification(s)")
    }

    /**
     * Tell the desktop which missed calls the phone has already acknowledged. CallLog's NEW
     * flag is the phone's own unread mark for a missed call — the dialer clears it once the
     * call has been seen, and from then on the phone does not show it as missed either. The
     * app counts the call until that happens, so the desktop needs the list to stop counting
     * calls the phone has forgotten; ids it has never stored are simply ignored.
     */
    private fun sendSeenMissedCalls() {
        val ids = JSONArray()
        try {
            contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(CallLog.Calls._ID),
                "${CallLog.Calls.TYPE} = ? AND ${CallLog.Calls.NEW} = 0",
                arrayOf(CallLog.Calls.MISSED_TYPE.toString()),
                "${CallLog.Calls._ID} ASC"
            )?.use { c -> while (c.moveToNext()) ids.put(c.getLong(0)) }
        } catch (e: Exception) {
            Log.w(TAG, "call log read failed: ${e.message}")
            return
        }
        if (ids.length() == 0) return
        emit(JSONObject().put("t", "missed-read").put("call_ids", ids))
    }

    // ---------------------------------------------------------------- notification

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL, "Bridge", NotificationManager.IMPORTANCE_LOW)
            ch.description = "Connection to the desktop"
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
    }

    private fun notification(text: String): Notification =
        NotificationCompat.Builder(this, CHANNEL)
            .setContentTitle("Droidleash")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setOngoing(true)
            .setSilent(true)
            .build()

    private fun updateNotification() {
        getSystemService(NotificationManager::class.java)
            .notify(1, notification(status))
    }

    override fun onDestroy() {
        stopping = true
        if (instance === this) instance = null
        pendingSms.clear()
        handler.removeCallbacksAndMessages(null)
        networkCallback?.let { cb ->
            try {
                getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb)
            } catch (e: Exception) {
                Log.w(TAG, "network callback not unregistered: ${e.message}")
            }
        }
        networkCallback = null
        socket?.close(1000, "destroyed")
        socket = null
        status = "stopped"
        super.onDestroy()
    }
}
