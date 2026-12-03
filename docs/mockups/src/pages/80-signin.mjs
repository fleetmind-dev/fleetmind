// Sign-in: one operator, a passkey, and the states around it.

import { banner, btn, doc, ic } from '../lib.mjs';

const G = 'Sign-in';
const box = (inner) => `<main class="auth"><div class="auth__box"><p class="auth__brand"><span class="av av--lg av--mark">${ic('mark')}</span>Fleetmind</p>
${inner}</div><footer class="auth__foot"><span>conductor.example.com</span><span>v0.4.2</span></footer></main>`;

const main = (extra = '', { busy = false } = {}) => box(`<h1>Sign in</h1><p>Use the passkey you set up on this device, or a one-time code from the chat.</p>
${extra}
${busy ? `<p class="live" role="status">${ic('spin', 'spin')}<span>Waiting for your passkey…</span></p>` : btn('Continue with passkey', { href: 'chat.html', kind: 'primary lg block', icon: 'key' })}
${btn('Use a code from the chat', { kind: 'quiet block' })}`);

const page = (file, name, purpose, body) => ({ file, group: G, name, purpose, html: doc({ title: 'Sign in', body }) });

export default [
  page('signin.html', 'Sign in', 'One operator signs in with a passkey, or a one-time code the master sends in the chat.', main()),
  page('signin-checking.html', 'Sign in, checking', 'Loading state while the browser asks for the passkey.', main('', { busy: true })),
  page('signin-error.html', 'Sign in, failed', 'Error state: the passkey was not accepted; says what to try next.', main(banner({ kind: 'bad', icon: 'alert', title: 'That passkey did not work', body: 'It may belong to another conductor. Try again or ask the master for a code.' }))),
  page('signin-expired.html', 'Session expired', 'After a long idle time: sign in again and land back where you were.', main(banner({ icon: 'clock', title: 'Your session expired', body: 'Sign in again to go back to the chat you had open.' }))),
];
