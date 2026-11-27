import assert from 'node:assert/strict';
import http from 'node:http';
import { detectEmailDomainTypo } from '../src/utils/emailNormalization.ts';
import { sendEmail, testBothEmailProviders, isSandboxResendSender } from '../server/email/emailService.ts';

console.log('--- STARTING EMAIL ENGINE & SETTINGS VERIFICATION SUITE ---\n');

// 1. Typo detection tests
{
  const t1 = detectEmailDomainTypo('wreugp9ijujr@gamil.com');
  assert.equal(t1.hasTypo, true);
  assert.equal(t1.suggestedEmail, 'wreugp9ijujr@gmail.com');

  const t2 = detectEmailDomainTypo('user@gmil.com');
  assert.equal(t2.hasTypo, true);
  assert.equal(t2.suggestedEmail, 'user@gmail.com');

  const t3 = detectEmailDomainTypo('user@yaho.com');
  assert.equal(t3.hasTypo, true);
  assert.equal(t3.suggestedEmail, 'user@yahoo.com');

  const ok = detectEmailDomainTypo('valid.user@gmail.com');
  assert.equal(ok.hasTypo, false);
  console.log('✅ 1. Domain typo detection passed (@gamil.com, @gmil.com, @yaho.com caught).');
}

// 2. Sandbox detection test
{
  assert.equal(isSandboxResendSender('TechFix Support <onboarding@resend.dev>'), true);
  assert.equal(isSandboxResendSender('TechFix Support <support@techfixpeshawar.com>'), false);
  console.log('✅ 2. Resend sandbox sender detection passed.');
}

// 3. Resend + SMTP failover & dual-test verification with mocked fetch
{
  const originalFetch = globalThis.fetch;
  let resendCalls = 0;

  // Mock Resend API success & failure scenarios
  globalThis.fetch = (async (url: any, init: any) => {
    const urlStr = String(url);
    if (urlStr.includes('api.resend.com/emails')) {
      resendCalls++;
      const auth = init?.headers?.Authorization || '';
      if (auth.includes('re_valid_key_123456')) {
        return new Response(JSON.stringify({ id: 'resend_msg_001' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ message: 'API key is invalid' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch(url, init);
  }) as any;

  try {
    // 3a. Resend succeeds when valid key is passed in-memory (overriding invalid env key)
    process.env.RESEND_API_KEY = 're_stale_invalid_env_key';
    const resOk = await sendEmail({
      to: 'techfixpeshawar@gmail.com',
      subject: '[TEST] Resend Precedence Check',
      text: 'Testing Resend override',
      preferredProvider: 'resend',
      inMemorySettings: {
        resendApiKey: 're_valid_key_123456',
        resendFromEmail: 'TechFix Support <onboarding@resend.dev>',
        resendTargetEmail: 'techfixpeshawar@gmail.com'
      }
    });
    assert.equal(resOk.success, true);
    assert.equal(resOk.provider, 'resend');
    assert.equal(resOk.messageId, 'resend_msg_001');
    console.log('✅ 3a. Saved Resend API key overrides stale env var and sends via Resend.');

    // 3b. Bidirectional failover: SMTP mode fails -> automatically fails over to Resend!
    const failoverRes = await sendEmail({
      to: 'techfixpeshawar@gmail.com',
      subject: 'SMTP -> Resend Failover Test',
      text: 'Testing failover',
      preferredProvider: 'gmail_smtp',
      customGmailUser: 'techfixpeshawar@gmail.com',
      customGmailPass: '', // Missing SMTP pass triggers failover to Resend
      inMemorySettings: {
        resendApiKey: 're_valid_key_123456',
        resendFromEmail: 'TechFix Support <onboarding@resend.dev>',
        resendTargetEmail: 'techfixpeshawar@gmail.com'
      }
    });
    assert.equal(failoverRes.success, true);
    assert.equal(failoverRes.provider, 'resend');
    assert.ok(failoverRes.failoverNote && failoverRes.failoverNote.includes('Switched to Backup (RESEND)'));
    console.log('✅ 3b. Bidirectional failover (SMTP -> Resend) works cleanly.');

    // 3c. Dual-engine independent check (no FormSubmit HTML crash!)
    const dual = await testBothEmailProviders({
      to: 'techfixpeshawar@gmail.com',
      subject: 'Dual Test',
      text: 'Dual check',
      customGmailUser: 'techfixpeshawar@gmail.com',
      customGmailPass: '',
      inMemorySettings: {
        resendApiKey: 're_valid_key_123456',
        resendFromEmail: 'TechFix Support <onboarding@resend.dev>'
      }
    });
    assert.equal(dual.resend.success, true);
    assert.equal(dual.smtp.success, false);
    assert.ok(dual.smtp.error && dual.smtp.error.includes('not configured'));
    console.log('✅ 3c. Dual-engine test isolates SMTP and Resend results without FormSubmit.');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.RESEND_API_KEY;
  }
}

// 4. Server integration check: settings preservation, sanitization, and @gamil.com rejection
{
  const { default: app } = await import('../server.ts');
  const server: http.Server = app.listen(5299);
  await new Promise(r => setTimeout(r, 500));
  const baseUrl = 'http://localhost:5299';

  try {
    const adminPassword = process.env.ADMIN_PASSWORD || process.env.ADMIN_SECRET || 'safi2025';
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: adminPassword })
    });
    assert.equal(loginRes.status, 200, 'Admin login should succeed');
    const { token } = await loginRes.json();

    // Save Resend key + Gmail pass
    const saveRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        settings: {
          emailProvider: 'auto',
          resendApiKey: 're_integration_test_key_999999',
          gmailUser: 'techfixpeshawar@gmail.com',
          gmailAppPassword: 'abcd efgh ijkl mnop',
          resendFromEmail: 'TechFix Support <onboarding@resend.dev>',
          resendTargetEmail: 'techfixpeshawar@gmail.com'
        }
      })
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.settings.resendApiKey, undefined, 'PUT response must not leak raw Resend key');
    assert.equal(saveJson.settings.gmailAppPassword, undefined, 'PUT response must not leak raw Gmail pass');
    assert.equal(saveJson.settings.resendApiKeyConfigured, true);
    assert.equal(saveJson.settings.gmailAppPasswordConfigured, true);

    // Save again with blank credentials -> must PRESERVE saved values!
    const blankSaveRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        settings: {
          emailProvider: 'gmail_smtp',
          resendApiKey: '',
          gmailAppPassword: ''
        }
      })
    });
    assert.equal(blankSaveRes.status, 200);
    const blankJson = await blankSaveRes.json();
    assert.equal(blankJson.settings.resendApiKeyConfigured, true, 'Blank save must preserve Resend key');
    assert.equal(blankJson.settings.gmailAppPasswordConfigured, true, 'Blank save must preserve Gmail App Password');

    // Create a booking with typo email and test confirmation rejection
    const typoBookingRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Typo Test User',
        phone: `0301${Math.floor(1000000 + Math.random() * 9000000)}`,
        email: 'wreugp9ijujr@gamil.com',
        area: 'University Town',
        serviceRequired: 'Windows Installation',
        problemDescription: 'Testing @gamil.com typo guard rejection.'
      })
    });
    assert.equal(typoBookingRes.status, 201);
    const { booking } = await typoBookingRes.json();

    const confirmEmailRes = await fetch(`${baseUrl}/api/admin/bookings/${encodeURIComponent(booking.id)}/send-confirmation-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({})
    });
    assert.equal(confirmEmailRes.status, 400, '@gamil.com should be rejected with HTTP 400');
    const confirmEmailErr = await confirmEmailRes.json();
    assert.ok(confirmEmailErr.error.includes('wreugp9ijujr@gmail.com'), 'Should suggest @gmail.com');

    // Cleanup test booking
    await fetch(`${baseUrl}/api/admin/bookings/${encodeURIComponent(booking.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });

    console.log('✅ 4. Server integration checks passed (secret hygiene, blank preservation, @gamil.com guard).');
  } finally {
    server.close();
  }
}

console.log('\n🎉 ALL EMAIL ENGINE & SETTINGS VERIFICATION TESTS PASSED!');
process.exit(0);
