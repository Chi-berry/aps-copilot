import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 只为本机模拟的 AS 创建临时证书。Ocean 客户端只在该次连接信任这张证书。
export function localCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'ocean-as-'))
  const key = join(dir, 'key.pem')
  const cert = join(dir, 'cert.pem')
  try {
    const git = process.platform === 'win32' ? [
      join(process.env.LOCALAPPDATA || '', 'Programs/Git/usr/bin/openssl.exe'),
      join(process.env.ProgramFiles || '', 'Git/usr/bin/openssl.exe'),
    ] : []
    const openssl = git.find(file => existsSync(file)) || 'openssl'
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-days', '7', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout', key, '-out', cert,
    ], { windowsHide: true, stdio: 'pipe' })
    return { key: readFileSync(key), cert: readFileSync(cert) }
  } catch {
    throw new Error('无法生成本机演示证书，请安装 OpenSSL 1.1.1+ 或 Git for Windows。')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
