package hu.monda.droidleash

import android.content.Context

/** Connection settings, kept in SharedPreferences. */
class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("droidleash", Context.MODE_PRIVATE)

    var host: String
        get() = sp.getString("host", "") ?: ""
        set(v) = sp.edit().putString("host", v.trim()).apply()

    var port: Int
        get() = sp.getInt("port", 8787)
        set(v) = sp.edit().putInt("port", v).apply()

    var token: String
        get() = sp.getString("token", "") ?: ""
        set(v) = sp.edit().putString("token", v.trim()).apply()

    /** Highest CallLog _ID whose missed-call frame the desktop acknowledged; -1 = never synced. */
    var missedCursor: Long
        get() = sp.getLong("missed_cursor", -1L)
        set(v) = sp.edit().putLong("missed_cursor", v).apply()

    fun configured() = host.isNotEmpty() && token.isNotEmpty() && port > 0
}
