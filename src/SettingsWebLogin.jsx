import React, { useState } from 'react';
import { DEFAULT_WEB_AUTH } from './data';
import { webLogout } from './storage';

function randomSecret() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  const values = new Uint8Array(16);
  crypto?.getRandomValues?.(values);
  return values.length ? [...values].map((byte) => byte.toString(16).padStart(2, '0')).join('') : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function pbkdf2Hex(password, salt, iterations) {
  if (!crypto?.subtle) return sha256Hex(`${salt}\0${password}`);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations },
    key,
    256,
  );
  return [...new Uint8Array(bits)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hashWebPassword(password, salt = randomSecret()) {
  const iterations = DEFAULT_WEB_AUTH.passwordIterations;
  return {
    passwordSalt: salt,
    passwordHash: await pbkdf2Hex(password, salt, iterations),
    passwordAlgorithm: 'pbkdf2-sha256',
    passwordIterations: iterations,
  };
}

export function WebLoginSection({ networkControlledByHost, remoteClient, state, updateState }) {
  const [webPassword, setWebPassword] = useState('');
  const [webPasswordConfirm, setWebPasswordConfirm] = useState('');
  const [webAuthNotice, setWebAuthNotice] = useState('');
  const [webAuthError, setWebAuthError] = useState('');

  const updateWebAuth = (patch) => {
    updateState((current) => ({ ...current, webAuth: { ...(current.webAuth || DEFAULT_WEB_AUTH), ...patch } }));
  };

  const saveWebPassword = async () => {
    setWebAuthError('');
    setWebAuthNotice('');
    if (webPassword.length < 8) {
      setWebAuthError('Use at least 8 characters for the admin password.');
      return;
    }
    if (webPassword !== webPasswordConfirm) {
      setWebAuthError('Password confirmation does not match.');
      return;
    }
    try {
      const hashed = await hashWebPassword(webPassword);
      updateWebAuth({ ...hashed, sessionSecret: randomSecret() });
      setWebPassword('');
      setWebPasswordConfirm('');
      setWebAuthNotice('Admin password saved.');
    } catch (error) {
      setWebAuthError(String(error?.message || error));
    }
  };

  const setWebLoginEnabled = (enabled) => {
    setWebAuthError('');
    setWebAuthNotice('');
    if (enabled && !state.webAuth?.passwordHash) {
      setWebAuthError('Set an admin password before enabling web login.');
      return;
    }
    updateWebAuth({ enabled, sessionSecret: state.webAuth?.sessionSecret || randomSecret() });
  };

  const logoutWebSession = async () => {
    setWebAuthError('');
    try {
      await webLogout();
      window.location.reload();
    } catch (error) {
      setWebAuthError(String(error?.message || error));
    }
  };

  return (
    <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Web Login Security</h2>
            <p>Require an admin login for browser access when using a domain or reverse proxy.</p>
          </div>
          <label className="check-row settings-toggle">
            <input
              type="checkbox"
              checked={Boolean(state.webAuth?.enabled)}
              onChange={(event) => setWebLoginEnabled(event.target.checked)}
              disabled={networkControlledByHost}
            />
            Require admin login
          </label>
        </div>
        {remoteClient && (
          <div className="settings-actions left-actions">
            <button className="secondary" onClick={logoutWebSession}>Log Out This Browser</button>
          </div>
        )}
        <div className="web-auth-grid">
          <label>
            Apply login to
            <select value={state.webAuth?.scope || 'domain'} onChange={(event) => updateWebAuth({ scope: event.target.value })} disabled={networkControlledByHost}>
              <option value="domain">Domain/proxy access only</option>
              <option value="all">All browser access</option>
            </select>
          </label>
          <label>
            Admin username
            <input value={state.webAuth?.username || 'admin'} onChange={(event) => updateWebAuth({ username: event.target.value || 'admin' })} disabled={networkControlledByHost} />
          </label>
          <label>
            Remember device days
            <input
              type="number"
              min="1"
              max="365"
              value={state.webAuth?.rememberDays || 30}
              onChange={(event) => updateWebAuth({ rememberDays: Number(event.target.value) || 30 })}
              disabled={networkControlledByHost}
            />
          </label>
          <label>
            Allowed domains
            <input
              value={state.webAuth?.allowedHosts || ''}
              onChange={(event) => updateWebAuth({ allowedHosts: event.target.value })}
              placeholder="buildbook.example.com, *.tailnet.ts.net"
              disabled={networkControlledByHost}
            />
          </label>
        </div>
        {networkControlledByHost ? (
          <p className="settings-note">Password changes are only available in the host desktop app. Open BuildBook on the host computer to change the admin password.</p>
        ) : (
          <div className="web-auth-password-row">
            <label>
              New password
              <input type="password" value={webPassword} onChange={(event) => setWebPassword(event.target.value)} autoComplete="new-password" />
            </label>
            <label>
              Confirm password
              <input type="password" value={webPasswordConfirm} onChange={(event) => setWebPasswordConfirm(event.target.value)} autoComplete="new-password" />
            </label>
            <button className="secondary" onClick={saveWebPassword}>Save Password</button>
          </div>
        )}
        <p className="settings-note">
          Password status: {state.webAuth?.passwordHash || (networkControlledByHost && state.webAuth?.passwordSet) ? 'set' : 'not set'}. Local desktop use never requires this login. Local IP and localhost access are always allowed.
        </p>
        {webAuthNotice && <p className="success-text">{webAuthNotice}</p>}
        {webAuthError && <p className="error-text">{webAuthError}</p>}
      </section>
    </>
  );
}
