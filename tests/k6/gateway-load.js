// Prueba de carga del API Gateway (Kong) con Grafana k6.
//
// Mide la latencia que añade el gateway (validación JWT + auth-perimeter +
// enrutamiento) usando el upstream echo de tests/ci/docker-compose.ci.yml.
//
//   k6 run -e GATEWAY_URL=http://localhost:8000 -e JWT_SECRET=<secreto> tests/k6/gateway-load.js
import http from 'k6/http';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import { check } from 'k6';

const GATEWAY_URL = __ENV.GATEWAY_URL || 'http://localhost:8000';
const JWT_SECRET = __ENV.JWT_SECRET;
const DURATION = __ENV.LOAD_DURATION || '1m';

export const options = {
  scenarios: {
    authorized: {
      executor: 'ramping-arrival-rate',
      exec: 'authorized',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 20,
      maxVUs: 100,
      stages: [
        { duration: '15s', target: 100 },
        { duration: DURATION, target: 100 },
        { duration: '10s', target: 0 },
      ],
      tags: { flow: 'authorized' },
    },
    // Tráfico con tokens inválidos: el gateway debe rechazarlo rápido.
    rejected: {
      executor: 'constant-arrival-rate',
      exec: 'rejected',
      rate: 20,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 10,
      maxVUs: 40,
      tags: { flow: 'rejected' },
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{flow:authorized}': ['p(95)<300', 'p(99)<800'],
    'http_req_duration{flow:rejected}': ['p(95)<100'],
  },
};

function b64url(value) {
  return encoding.b64encode(value, 'rawurl');
}

function sign(claims) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify(claims));
  const signature = crypto.hmac('sha256', JWT_SECRET, `${header}.${payload}`, 'base64rawurl');
  return `${header}.${payload}.${signature}`;
}

export function setup() {
  if (!JWT_SECRET) throw new Error('Define JWT_SECRET (el mismo que usa Kong)');
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'urn:fmat:restaurant:auth',
    aud: 'urn:fmat:restaurant',
    sub: 'user-k6',
    staffId: 'ADM000001',
    roles: ['ADMINISTRADOR'],
    permissions: ['menu:view'],
    mustChangePassword: false,
    iat: now,
    exp: now + 3600,
  };
  return {
    valid: sign(claims),
    wrongAud: sign({ ...claims, aud: 'urn:otro:sistema' }),
  };
}

const ROUTES = [
  { name: 'menu', path: '/api/v1/menu', expectedPath: '/api/v1/menu' },
  { name: 'orders', path: '/api/v1/orders', expectedPath: '/api/v1/orders' },
  { name: 'inventory', path: '/api/v1/inventory/items?limit=10', expectedPath: '/items' },
  { name: 'kitchen', path: '/api/v1/kitchen/tickets', expectedPath: '/api/v1/kitchen/tickets' },
  { name: 'auth-me', path: '/api/v1/auth/me', expectedPath: '/api/v1/auth/me' },
];

export function authorized(data) {
  const route = ROUTES[Math.floor(Math.random() * ROUTES.length)];
  const res = http.get(`${GATEWAY_URL}${route.path}`, {
    headers: { Authorization: `Bearer ${data.valid}`, 'X-User-Id': 'spoofed' },
    tags: { name: route.name },
  });
  check(res, {
    'status 200': (r) => r.status === 200,
    'ruta correcta en upstream': (r) => r.json('path') === route.expectedPath,
    'identidad del token, no la falsificada': (r) => r.json('headers.x-user-id') === 'user-k6',
  });
}

const REJECTED_PARAMS = { responseCallback: http.expectedStatuses(401) };

export function rejected(data) {
  const useWrongAud = Math.random() < 0.5;
  const res = http.get(`${GATEWAY_URL}/api/v1/menu`, {
    ...REJECTED_PARAMS,
    headers: useWrongAud ? { Authorization: `Bearer ${data.wrongAud}` } : {},
    tags: { name: useWrongAud ? 'wrong-aud' : 'no-token' },
  });
  check(res, { 'rechazado con 401': (r) => r.status === 401 });
}

export function handleSummary(data) {
  const m = data.metrics;
  const p = (k, q) => m[k]?.values[q]?.toFixed(1) ?? 'n/a';
  const lines = [
    '',
    '=== Resumen k6 (API Gateway) ===',
    `Peticiones:          ${m.http_reqs.values.count}`,
    `Fallidas:            ${(m.http_req_failed.values.rate * 100).toFixed(2)} %`,
    `Checks OK:           ${(m.checks.values.rate * 100).toFixed(2)} %`,
    `p95 autorizadas:     ${p('http_req_duration{flow:authorized}', 'p(95)')} ms`,
    `p95 rechazadas:      ${p('http_req_duration{flow:rejected}', 'p(95)')} ms`,
    '',
  ];
  for (const [name, metric] of Object.entries(m)) {
    for (const [expr, res] of Object.entries(metric.thresholds || {})) {
      lines.push(`${res.ok ? '✓' : '✗'} ${name}: ${expr}`);
    }
  }
  return {
    'k6-summary.json': JSON.stringify(data, null, 2),
    stdout: lines.join('\n') + '\n',
  };
}
