// Firma un access token HS256 equivalente al que emite Auth-Backend, con el
// JWT_SECRET efímero de CI. Lo usa el escaneo de OWASP ZAP para autenticarse.
//   JWT_SECRET=... node tests/ci/sign-jwt.js
const crypto = require('crypto');

const secret = process.env.JWT_SECRET;
if (!secret) {
  console.error('Falta JWT_SECRET');
  process.exit(1);
}

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const header = b64url({ alg: 'HS256', typ: 'JWT' });
const payload = b64url({
  iss: 'urn:fmat:restaurant:auth',
  aud: 'urn:fmat:restaurant',
  sub: 'user-zap',
  staffId: 'ADM000001',
  roles: ['ADMINISTRADOR'],
  permissions: [],
  mustChangePassword: false,
  iat: now,
  exp: now + 3600,
});
const signature = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');

process.stdout.write(`${header}.${payload}.${signature}\n`);
