/* Client-side encryption for the planner.
 *
 * The server only ever holds a keyring (salt + two wrapped copies of the data
 * key) and an opaque ciphertext blob. The passphrase, the data key and the
 * plaintext document never leave this browser.
 *
 *   passphrase --PBKDF2-SHA256(310k, salt)--> KEK  --AES-GCM--> wrapped data key
 *   recovery key (random 256-bit)              --AES-GCM--> wrapped data key
 *   data key                                    --AES-GCM--> document
 */
(function () {
  'use strict';

  var ITERATIONS = 310000;
  var KEYRING_VERSION = 1;
  var DOC_VERSION = 1;
  var subtle = (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null;

  function bytes(n) {
    var b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return b;
  }

  function toB64(buf) {
    var b = new Uint8Array(buf);
    var s = '';
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  }

  function fromB64(str) {
    var s = atob(str);
    var b = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b;
  }

  function utf8(str) { return new TextEncoder().encode(str); }
  function unutf8(buf) { return new TextDecoder().decode(buf); }

  function b64urlToBytes(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return fromB64(s);
  }

  /* ------------------------------ recovery key ----------------------------- */

  // Crockford base32, no I/L/O/U, so it can be read off paper without mistakes.
  var ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

  function encodeRecovery(raw) {
    var out = '';
    var bits = 0, value = 0;
    for (var i = 0; i < raw.length; i++) {
      value = (value << 8) | raw[i];
      bits += 8;
      while (bits >= 5) {
        out += ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
    return (out.match(/.{1,4}/g) || []).join('-');
  }

  function decodeRecovery(text) {
    var clean = String(text || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
      .replace(/I/g, '1').replace(/L/g, '1').replace(/O/g, '0').replace(/U/g, 'V');
    var out = [], bits = 0, value = 0;
    for (var i = 0; i < clean.length; i++) {
      var idx = ALPHABET.indexOf(clean[i]);
      if (idx < 0) throw new Error('That recovery key has a character that is not part of a key.');
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    if (out.length !== 32) throw new Error('That recovery key is not complete.');
    return new Uint8Array(out);
  }

  /* -------------------------------- primitives ------------------------------ */

  function deriveKek(passphrase, salt, iterations) {
    return subtle.importKey('raw', utf8(passphrase), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return subtle.deriveKey(
          { name: 'PBKDF2', salt: salt, iterations: iterations || ITERATIONS, hash: 'SHA-256' },
          base,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
      });
  }

  function importAes(raw) {
    return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  function seal(key, plaintext) {
    var iv = bytes(12);
    return subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, plaintext).then(function (ct) {
      return { iv: toB64(iv), ct: toB64(ct) };
    });
  }

  function open(key, box) {
    return subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv) }, key, fromB64(box.ct));
  }

  /* --------------------------------- keyring -------------------------------- */

  // Creates a brand new keyring for a passphrase and returns the recovery key
  // text exactly once. Nothing here is stored anywhere by this function.
  // The page checks this before it gets here, and so does this: the library is
  // the thing that actually derives the key, so it is the thing that holds the
  // line.
  var MIN_PASSPHRASE = 12;

  function checkPassphrase(passphrase) {
    if (String(passphrase || '').length < MIN_PASSPHRASE) {
      throw new Error('Use a passphrase with at least 12 characters.');
    }
  }

  function createKeyring(passphrase) {
    checkPassphrase(passphrase);
    if (!passphrase || passphrase.length < 8) {
      return Promise.reject(new Error('Use at least 8 characters for the passphrase.'));
    }
    var dekRaw = bytes(32);
    var recoveryRaw = bytes(32);
    var salt = bytes(16);
    var iterations = ITERATIONS;
    return Promise.all([importAes(dekRaw), importAes(recoveryRaw), deriveKek(passphrase, salt, iterations)])
      .then(function (keys) {
        var dekKey = keys[0], recoveryKey = keys[1], kek = keys[2];
        return Promise.all([
          seal(kek, dekRaw),
          seal(recoveryKey, dekRaw),
          importAes(dekRaw),
        ]).then(function (r) {
          return {
            dek: r[2],
            dekRaw: dekRaw,
            recoveryText: encodeRecovery(recoveryRaw),
            keyring: {
              v: KEYRING_VERSION,
              kdf: { algo: 'PBKDF2-SHA256', iterations: iterations, salt: toB64(salt) },
              wrappedByPass: r[0],
              wrappedByRecovery: r[1],
              createdAt: new Date().toISOString(),
            },
          };
        });
      });
  }

  function unwrapWithPassphrase(passphrase, keyring) {
    if (!keyring || !keyring.wrappedByPass) return Promise.reject(new Error('This account has no key yet.'));
    var salt = fromB64(keyring.kdf.salt);
    return deriveKek(passphrase, salt, keyring.kdf.iterations)
      .then(function (kek) { return open(kek, keyring.wrappedByPass); })
      .then(function (raw) { return { dek: null, dekRaw: new Uint8Array(raw) }; })
      .then(function (r) { return importAes(r.dekRaw).then(function (k) { return { dek: k, dekRaw: r.dekRaw }; }); })
      .catch(function () { throw new Error('That passphrase did not open this planner.'); });
  }

  function unwrapWithRecovery(text, keyring) {
    if (!keyring || !keyring.wrappedByRecovery) return Promise.reject(new Error('This account has no recovery key.'));
    var raw;
    try { raw = decodeRecovery(text); } catch (e) { return Promise.reject(e); }
    return importAes(raw)
      .then(function (k) { return open(k, keyring.wrappedByRecovery); })
      .then(function (dekRawBytes) { return importAes(new Uint8Array(dekRawBytes)).then(function (dek) { return { dek: dek, dekRaw: new Uint8Array(dekRawBytes) }; }); })
      .catch(function () { throw new Error('That recovery key did not open this planner.'); });
  }

  // Re-wraps an existing data key under a new passphrase; the recovery copy and
  // the data itself are untouched.
  function rewrapPassphrase(dekRaw, passphrase, keyring) {
    checkPassphrase(passphrase);
    if (!passphrase || passphrase.length < 8) {
      return Promise.reject(new Error('Use at least 8 characters for the passphrase.'));
    }
    var salt = bytes(16);
    return deriveKek(passphrase, salt, ITERATIONS).then(function (kek) {
      return seal(kek, dekRaw).then(function (box) {
        var next = JSON.parse(JSON.stringify(keyring));
        next.v = KEYRING_VERSION;
        next.kdf = { algo: 'PBKDF2-SHA256', iterations: ITERATIONS, salt: toB64(salt) };
        next.wrappedByPass = box;
        next.rotatedAt = new Date().toISOString();
        return next;
      });
    });
  }

  /* --------------------------------- document ------------------------------- */

  function encryptDoc(dek, doc) {
    return seal(dek, utf8(JSON.stringify(doc))).then(function (box) {
      return { v: DOC_VERSION, alg: 'AES-256-GCM', iv: box.iv, ct: box.ct };
    });
  }

  function decryptDoc(dek, blob) {
    if (!blob || !blob.ct) return Promise.reject(new Error('Nothing saved yet.'));
    return open(dek, blob).then(function (buf) {
      var text = unutf8(buf);
      try { return JSON.parse(text); }
      catch (e) { throw new Error('The saved planner could not be read.'); }
    });
  }

  function fingerprint(dekRaw) {
    return subtle.digest('SHA-256', dekRaw).then(function (d) {
      return toB64(d).replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase().match(/.{1,4}/g).join('-');
    });
  }

  var api = {
    ITERATIONS: ITERATIONS,
    MIN_PASSPHRASE: MIN_PASSPHRASE,
    available: !!subtle,
    toB64: toB64,
    fromB64: fromB64,
    encodeRecovery: encodeRecovery,
    decodeRecovery: decodeRecovery,
    createKeyring: createKeyring,
    unwrapWithPassphrase: unwrapWithPassphrase,
    unwrapWithRecovery: unwrapWithRecovery,
    rewrapPassphrase: rewrapPassphrase,
    encryptDoc: encryptDoc,
    decryptDoc: decryptDoc,
    fingerprint: fingerprint,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.PlannerCrypto = api;
})();
