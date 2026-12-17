/**
 * SHIENORICA お問い合わせフォームの中継（Google Apps Script ウェブアプリ）
 *
 * 公開サイトの _worker.js から届いた内容を、運営者の Gmail に1通のメールとして通知する。
 * このファイルは公開サイトには含めない（dist に入らない）。運営者が自分の Google アカウントで設定する。
 *
 * 設定（スクリプト プロパティ）
 *   RELAY_SECRET   _worker.js の CONTACT_RELAY_SECRET と同じ、推測できない長い文字列
 *   NOTIFY_TO      通知先（例：shienorica.contact@gmail.com）
 *   DAILY_LIMIT    任意。1日に通知する上限（既定 30。Apps Script の個人アカウントの上限は 100通/日）
 *
 * 安全対策
 *   - 合言葉が一致しない・形式が違う要求は送信しない
 *   - 1日の上限と、同じ内容の連続送信（10分以内）を止める
 *   - お問い合わせ内容をスプレッドシート等に保存しない。ログにも出さない
 *   - 成功したときだけ {"ok":true} を返す
 */
var LIMITS = { name: 100, email: 254, subject: 150, message: 5000 };

function doPost(e) {
  try {
    var props = PropertiesService.getScriptProperties();
    var secret = props.getProperty('RELAY_SECRET');
    var to = props.getProperty('NOTIFY_TO');
    if (!secret || secret.length < 32 || !to) return reply_(false, 'not_configured');

    var data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!safeEqual_(String(data.secret || ''), secret)) return reply_(false, 'forbidden');

    var name = clean_(data.name, LIMITS.name, false);
    var email = clean_(data.email, LIMITS.email, false);
    var subject = clean_(data.subject, LIMITS.subject, false);
    var message = clean_(data.message, LIMITS.message, true);
    if (!name || !email || !subject || !message) return reply_(false, 'invalid');
    if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) return reply_(false, 'invalid');

    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var day = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
      var key = 'count_' + day;
      var count = Number(props.getProperty(key) || '0');
      var limit = Number(props.getProperty('DAILY_LIMIT') || '30');
      if (count >= limit) return reply_(false, 'daily_limit');

      var cache = CacheService.getScriptCache();
      var digest = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, email + '\n' + subject + '\n' + message));
      if (cache.get('dup_' + digest)) return reply_(false, 'duplicate');

      MailApp.sendEmail({
        to: to,
        replyTo: email,
        subject: '[SHIENORICA お問い合わせ] ' + subject,
        body: 'SHIENORICA のお問い合わせフォームから送信されました。\n\n'
          + 'お名前：' + name + '\n'
          + 'メールアドレス：' + email + '\n'
          + '件名：' + subject + '\n'
          + '受付日時：' + String(data.receivedAt || '') + '\n\n'
          + '--- お問い合わせ内容 ---\n' + message + '\n',
      });
      props.setProperty(key, String(count + 1));
      cache.put('dup_' + digest, '1', 600);
    } finally {
      lock.releaseLock();
    }
    return reply_(true);
  } catch (err) {
    return reply_(false, 'error'); // 内容を含む可能性があるため、詳細は返さない・記録しない
  }
}

function clean_(v, max, multiline) {
  if (typeof v !== 'string') return '';
  var t = (multiline ? v.replace(/\r\n?/g, '\n') : v).trim();
  if (!t || t.length > max) return '';
  var bad = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  return bad.test(t) ? '' : t;
}

function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function reply_(ok, error) {
  var body = ok ? { ok: true } : { ok: false, error: error || 'error' };
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}
