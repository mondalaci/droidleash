package hu.monda.droidleash

import android.Manifest
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

/**
 * The only screen: where the desktop is, whether we may use the radios,
 * and one switch that keeps the bridge running.
 */
class MainActivity : android.app.Activity() {

    private lateinit var prefs: Prefs
    private lateinit var status: TextView
    private lateinit var host: EditText
    private lateinit var port: EditText
    private lateinit var token: EditText
    private val handler = Handler(Looper.getMainLooper())
    private var asked = false

    private val wanted = buildList {
        add(Manifest.permission.RECEIVE_SMS)
        add(Manifest.permission.READ_SMS)
        add(Manifest.permission.SEND_SMS)
        add(Manifest.permission.READ_PHONE_STATE)
        add(Manifest.permission.READ_CALL_LOG)
        add(Manifest.permission.WRITE_CALL_LOG)
        add(Manifest.permission.CALL_PHONE)
        add(Manifest.permission.READ_CONTACTS)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            add(Manifest.permission.POST_NOTIFICATIONS)
        }
        // Android 16+: without this the LAN is unreachable and connects just time out.
        // Declared unconditionally; requesting it on older versions is a no-op.
        add("android.permission.ACCESS_LOCAL_NETWORK")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)

        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }

        status = TextView(this).apply { textSize = 15f; text = "…" }
        root.addView(status, rowParams())

        host = EditText(this).apply {
            hint = "desktop address, e.g. 192.168.1.216"
            setText(prefs.host)
            inputType = InputType.TYPE_CLASS_TEXT
        }
        root.addView(host, rowParams())

        port = EditText(this).apply {
            hint = "port"
            setText(prefs.port.toString())
            inputType = InputType.TYPE_CLASS_NUMBER
        }
        root.addView(port, rowParams())

        token = EditText(this).apply {
            hint = "token from the desktop"
            setText(prefs.token)
            inputType = InputType.TYPE_CLASS_TEXT
        }
        root.addView(token, rowParams())

        root.addView(button("Save & connect") {
            prefs.host = host.text.toString()
            prefs.port = port.text.toString().toIntOrNull() ?: 8787
            prefs.token = token.text.toString()
            startBridge(force = true)
        }, rowParams())

        root.addView(button("Stop") { BridgeService.stop(this) }, rowParams())
        root.addView(button("Grant permissions") { askPermissions() }, rowParams())
        root.addView(button("Allow notification access") { openNotificationAccess() }, rowParams())
        root.addView(button("Allow background operation") { askBatteryExemption() }, rowParams())

        val note = TextView(this).apply {
            textSize = 12f
            text = "Desktop must be reachable on this network. " +
                "The phone keeps a WebSocket open and forwards SMS as they arrive. " +
                "Notification access lets it skip SMS that the phone's SMS app blocks as spam " +
                "and dismiss missed-call notifications read on the desktop."
        }
        root.addView(note, rowParams())

        setContentView(ScrollView(this).apply { addView(root) })

        // opening the app is how you start it: configured means connect
        if (prefs.configured()) startBridge()
    }

    override fun onResume() {
        super.onResume()
        tick()
        // returning to the app also nudges a stalled connection to retry at once
        if (prefs.configured()) startBridge()
        // the permission dialogs only appear with the app in front, so ask on the way in
        if (!asked) {
            asked = true
            askPermissions()
        }
    }

    override fun onPause() {
        super.onPause()
        handler.removeCallbacksAndMessages(null)
    }

    private fun tick() {
        val missing = wanted.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        status.text = buildString {
            append(BridgeService.status)
            if (missing.isNotEmpty()) append("\nmissing permissions: ${missing.size}")
            if (!SmsNotifyListener.isAccessGranted(this@MainActivity)) {
                append("\nnotification access missing — blocked spam will be forwarded")
            }
        }
        handler.postDelayed({ tick() }, 1000)
    }

    private fun startBridge(force: Boolean = false) {
        if (!prefs.configured()) {
            status.text = "host and token are required"
            return
        }
        if (force) BridgeService.reconnect(this) else BridgeService.start(this)
    }

    private fun askPermissions() {
        val missing = wanted.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, missing.toTypedArray(), 1)
        }
    }

    private fun openNotificationAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val detail = Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                .putExtra(
                    Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME,
                    ComponentName(this, SmsNotifyListener::class.java).flattenToString(),
                )
            if (detail.resolveActivity(packageManager) != null) {
                startActivity(detail)
                return
            }
        }
        startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
    }

    private fun askBatteryExemption() {
        val pm = getSystemService(PowerManager::class.java)
        if (pm.isIgnoringBatteryOptimizations(packageName)) return
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
            .setData(Uri.parse("package:$packageName"))
        startActivity(intent)
    }

    private fun rowParams() = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
    ).apply { bottomMargin = (8 * resources.displayMetrics.density).toInt() }

    private fun button(label: String, onClick: () -> Unit) =
        Button(this).apply {
            text = label
            setOnClickListener { onClick() }
        }
}
