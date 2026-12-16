package hu.monda.droidleash

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.ContactsContract
import android.util.Base64
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * The phone book as the desktop wants it: name, number, and a small photo.
 *
 * Photos travel as base64 JPEG thumbnails rather than file paths — the desktop
 * cannot read the phone's storage, and a face on the quick-call strip is the
 * whole point of the exercise.
 */
object Contacts {
    private const val TAG = "Droidleash"
    private const val THUMB = 96
    private const val QUALITY = 70
    private const val LIMIT = 2000

    fun load(context: Context): JSONArray {
        val out = JSONArray()
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            Log.w(TAG, "phone book needs READ_CONTACTS")
            return out
        }

        val seen = HashSet<String>()
        try {
            context.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER,
                    ContactsContract.CommonDataKinds.Phone.PHOTO_THUMBNAIL_URI,
                ),
                null, null,
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} COLLATE LOCALIZED ASC"
            )?.use { c ->
                while (c.moveToNext() && out.length() < LIMIT) {
                    val name = c.getString(0)?.trim().orEmpty()
                    val number = c.getString(1)?.trim().orEmpty()
                    val key = digits(number)
                    // one entry per number: the same person often has several rows
                    if (key.length < 5 || !seen.add(key)) continue
                    val row = JSONObject()
                        .put("key", key)
                        .put("name", name.ifEmpty { number })
                        .put("number", number)
                    val photo = c.getString(2)
                    if (!photo.isNullOrEmpty()) {
                        thumbnail(context, Uri.parse(photo))?.let { row.put("photo", it) }
                    }
                    out.put(row)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "phone book query failed: ${e.message}")
        }
        return out
    }

    private fun digits(number: String) = number.filter { it.isDigit() }

    /** A square 96px JPEG, base64 — a few kilobytes per contact. */
    private fun thumbnail(context: Context, uri: Uri): String? = try {
        context.contentResolver.openInputStream(uri)?.use { input ->
            val source = BitmapFactory.decodeStream(input)
            if (source == null) {
                null
            } else {
                val side = minOf(source.width, source.height)
                val square = Bitmap.createBitmap(
                    source, (source.width - side) / 2, (source.height - side) / 2, side, side)
                val scaled = Bitmap.createScaledBitmap(square, THUMB, THUMB, true)
                val bytes = ByteArrayOutputStream()
                scaled.compress(Bitmap.CompressFormat.JPEG, QUALITY, bytes)
                Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
            }
        }
    } catch (e: Exception) {
        Log.w(TAG, "contact photo skipped: ${e.message}")
        null
    }
}
