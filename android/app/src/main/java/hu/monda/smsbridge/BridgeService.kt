package hu.monda.smsbridge

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.telecom.TelecomManager
import android.util.Log
import android.provider.CallLog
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
        const val ACTION_START = "hu.monda.smsbridge.START"
        const val ACTION_STOP = "hu.monda.smsbridge.STOP"
        const val ACTION_SMS = "hu.monda.smsbridge.SMS"
        const val ACTION_MISSED = "hu.monda.smsbridge.MISSED"
        const val EXTRA_SENDER = "sender"
        const val EXTRA_TEXT = "text"

        const val CHANNEL = "bridge"
        private const val TAG = "SmsBridge"

        @Volatile var status: String = "stopped"
            private set

        fun start(context: Context) {
            val intent = Intent(context, BridgeService::class.java).setAction(ACTION_START)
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

    private var socket: WebSocket? = null
    private var connected = false
    private var backoff = 1000L
    private var stopping = false

    // call state
    private var ringing = false
    private var offhook = false

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        createChannel()
        startForeground(1, notification("starting"))
        if (prefs.configured()) connect()
        registerCallListener()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopping = true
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
                emit(JSONObject().put("t", "sms").put("sender", sender).put("text", text)
                    .put("ts", System.currentTimeMillis()))
            }
            ACTION_MISSED -> {
                val sender = intent.getStringExtra(EXTRA_SENDER) ?: "unknown"
                emit(JSONObject().put("t", "missed-call").put("sender", sender)
                    .put("ts", System.currentTimeMillis()))
            }
            ACTION_START -> if (socket == null && !stopping) connect()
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

    private fun connect() {
        if (stopping || !prefs.configured()) return
        client = lanClient()
        val url = "ws://${prefs.host}:${prefs.port}/"
        status = "connecting to ${prefs.host}:${prefs.port}"
        Log.i(TAG, "connecting to $url")
        updateNotification()
        val request = Request.Builder().url(url).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                Log.i(TAG, "socket open")
                webSocket.send(JSONObject()
                    .put("t", "hello")
                    .put("token", prefs.token)
                    .put("name", Build.MODEL)
                    .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
                    .toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleMessage(text)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.w(TAG, "socket failed: ${t.message}", t)
                connected = false
                status = "offline: ${t.message ?: t::class.java.simpleName}"
                updateNotification()
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                connected = false
                status = if (stopping) "stopped" else "closed: $reason"
                updateNotification()
                if (!stopping) scheduleReconnect()
            }
        })
    }

    private fun scheduleReconnect() {
        socket = null
        if (stopping) return
        val delay = backoff
        backoff = (backoff * 2).coerceAtMost(30_000L)
        handler.postDelayed({ if (!stopping && socket == null) connect() }, delay)
    }

    private fun handleMessage(text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        when (msg.optString("t")) {
            "hello-ok" -> {
                Log.i(TAG, "authenticated")
                connected = true
                backoff = 1000L
                status = "connected to ${prefs.host}:${prefs.port}"
                updateNotification()
                flushPending()
                sendContacts()
            }
            "send-sms" -> sendSms(msg.optString("to"), msg.optString("text"))
            "call" -> placeCall(msg.optString("number"))
            "sync-contacts" -> sendContacts()
            "pong" -> {}
        }
    }

    private fun emit(payload: JSONObject) {
        val text = payload.toString()
        val ws = socket
        if (connected && ws != null) {
            ws.send(text)
        } else {
            if (pending.size > 100) pending.removeFirst()
            pending.addLast(text)
            scheduleReconnect()
        }
    }

    private fun flushPending() {
        val ws = socket ?: return
        while (pending.isNotEmpty()) ws.send(pending.removeFirst())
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
            status = "connected to ${prefs.host}:${prefs.port} · ${list.length()} contacts"
            updateNotification()
            emit(JSONObject().put("t", "contacts").put("list", list))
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
                    emit(JSONObject().put("t", "missed-call")
                        .put("sender", lastMissedNumber())
                        .put("ts", System.currentTimeMillis()))
                }
                ringing = false
                offhook = false
            }
        }
    }

    /** The listener no longer reports numbers, so read the newest missed entry. */
    private fun lastMissedNumber(): String {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CALL_LOG)
            != PackageManager.PERMISSION_GRANTED) return "unknown"
        return try {
            contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.TYPE),
                "${CallLog.Calls.TYPE} = ?",
                arrayOf(CallLog.Calls.MISSED_TYPE.toString()),
                "${CallLog.Calls.DATE} DESC"
            )?.use { c -> if (c.moveToFirst()) c.getString(0) ?: "unknown" else "unknown" }
                ?: "unknown"
        } catch (e: Exception) {
            "unknown"
        }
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
            .setContentTitle("smsbridge")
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
        socket?.close(1000, "destroyed")
        socket = null
        status = "stopped"
        super.onDestroy()
    }
}
