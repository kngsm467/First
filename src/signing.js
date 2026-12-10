// 에이전트 측 요청 서명 도우미 (RFC 9421 HTTP Message Signatures 부분집합, Ed25519)
// 에이전트 개발자가 그대로 가져다 쓸 수 있도록 서버 코드와 분리해 둔다.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export function generateAgentKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

/**
 * @returns {Record<string,string>} 요청에 추가할 헤더(Signature-Input, Signature, Content-Digest)
 */
export function signRequest({ method, url, body, agentId, privateKey, created = Math.floor(Date.now() / 1000), nonce = randomBytes(18).toString('base64url') }) {
  const u = new URL(url);
  const components = ['@method', '@authority', '@path'];
  const values = { '@method': method.toUpperCase(), '@authority': u.host, '@path': u.pathname };
  const headers = {};
  if (body) {
    headers['Content-Digest'] = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
    components.push('content-digest');
    values['content-digest'] = headers['Content-Digest'];
  }
  const params = `(${components.map((c) => `"${c}"`).join(' ')});created=${created};nonce="${nonce}";keyid="${agentId}";alg="ed25519"`;
  const base = [...components.map((c) => `"${c}": ${values[c]}`), `"@signature-params": ${params}`].join('\n');
  headers['Signature-Input'] = `sig1=${params}`;
  headers['Signature'] = `sig1=:${sign(null, Buffer.from(base), privateKey).toString('base64')}:`;
  return headers;
}
