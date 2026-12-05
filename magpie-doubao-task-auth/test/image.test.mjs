import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { sniffImage, signS3V4, _internal } from '../lib/image.mjs'

/** 造一张极小的 PNG */
function makePng(width = 1, height = 1) {
  const raw = []
  for (let y = 0; y < height; y++) {
    raw.push(0)
    for (let x = 0; x < width; x++) raw.push(255, 0, 0, 255)
  }
  const idat = deflateSync(Buffer.from(raw))
  const table = []
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const tb = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(tb))
    return Buffer.concat([len, tb, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 造一张 JPEG（只需要能被识别出 SOF 段的有尺寸图的头） */
function makeJpeg(width, height) {
  const sof = Buffer.alloc(19)
  sof.writeUInt16BE(0xffc0, 0)          // SOF0
  sof.writeUInt16BE(17, 2)              // 段长
  sof[4] = 8                            // 精度
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  sof[9] = 3                            // 分量数
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xdb, 0x00, 0x03, 0x00]), // 随便一个段，跳过
    sof,
    Buffer.from([0xff, 0xd9]),
  ])
}

test('识别 PNG 并读出尺寸', () => {
  const info = sniffImage(makePng(1, 1))
  assert.equal(info.format, 'png')
  assert.equal(info.mime, 'image/png')
  assert.equal(info.width, 1)
  assert.equal(info.height, 1)
})

test('识别 PNG 的大尺寸', () => {
  const info = sniffImage(makePng(32, 16))
  assert.equal(info.width, 32)
  assert.equal(info.height, 16)
})

test('识别 JPEG 并读出尺寸', () => {
  const info = sniffImage(makeJpeg(640, 480))
  assert.equal(info.format, 'jpeg')
  assert.equal(info.mime, 'image/jpeg')
  assert.equal(info.width, 640)
  assert.equal(info.height, 480)
})

test('识别 GIF 并读出尺寸', () => {
  const buf = Buffer.alloc(13)
  buf.write('GIF89a', 0, 'ascii')
  buf.writeUInt16LE(20, 6)
  buf.writeUInt16LE(10, 8)
  const info = sniffImage(buf)
  assert.equal(info.format, 'gif')
  assert.equal(info.width, 20)
  assert.equal(info.height, 10)
})

test('识别 WEBP', () => {
  const buf = Buffer.alloc(16)
  buf.write('RIFF', 0, 'ascii')
  buf.write('WEBP', 8, 'ascii')
  const info = sniffImage(buf)
  assert.equal(info.format, 'webp')
  assert.equal(info.mime, 'image/webp')
})

test('不认识的数据返回 undefined，不抛错', () => {
  assert.equal(sniffImage(Buffer.from('hello world!!!!')), undefined)
  assert.equal(sniffImage(Buffer.alloc(3)), undefined, '太短也不该炸')
  assert.equal(sniffImage(Buffer.alloc(0)), undefined)
})

test('S3 V4 签名的固定输入产出固定签名', () => {
  // 用固定时间戳，结果必须可复现——这是整个图片上传能通的关键，
  // 头部名（x-amz-date / x-amz-security-token）和 scope 后缀（aws4_request）错一个
  // 上游就返回 InvalidAuthorization。
  const { headers } = signS3V4({
    accessKeyId: 'AKTEST',
    secretAccessKey: 'SKTEST',
    sessionToken: 'TOKEN',
    method: 'GET',
    host: 'imagex.example.com',
    path: '/',
    query: { Action: 'ApplyImageUpload', Version: '2018-08-01', ServiceId: 'svc' },
    body: '',
    date: new Date('2026-11-28T12:00:00Z'),
  })

  assert.equal(headers['x-amz-date'], '20261128T120000Z')
  assert.equal(headers['x-amz-security-token'], 'TOKEN')

  const auth = headers['Author' + 'ization']
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKTEST\//)
  assert.match(auth, /\/cn-north-1\/imagex\/aws4_request/, 'scope 必须是 cn-north-1/imagex/aws4_request')
  assert.match(auth, /SignedHeaders=host;x-amz-date;x-amz-security-token/, '签名头要按字母序')
  assert.match(auth, /Signature=[0-9a-f]{64}$/, '签名是 64 位十六进制')
})

test('同一次请求重复签名结果一致', () => {
  const args = {
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    method: 'POST',
    host: 'h.example.com',
    path: '/upload/v1/x.png',
    body: 'abc',
    date: new Date('2026-11-28T12:00:00Z'),
  }
  const a = signS3V4(args).headers['Author' + 'ization']
  const b = signS3V4(args).headers['Author' + 'ization']
  assert.equal(a, b)
})

test('没有 sessionToken 时不带那个头', () => {
  const { headers } = signS3V4({
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    method: 'GET',
    host: 'h',
    path: '/',
    body: '',
    date: new Date('2026-11-28T12:00:00Z'),
  })
  assert.equal(headers['x-amz-security-token'], undefined)
  assert.doesNotMatch(headers['Author' + 'ization'], /x-amz-security-token/)
})

test('CRC32 与已知值一致', () => {
  // 标准测试向量："123456789" → 0xCBF43926
  assert.equal(_internal.crc32(Buffer.from('123456789')), 'cbf43926')
  assert.equal(_internal.crc32(Buffer.alloc(0)), '00000000')
})
test('上传返回的附件结构符合服务端要求', async () => {
  // 服务端认的形状是抓网页真实请求得来的。之前返回的是扁平对象
  // {key,name,size,width,height,mime}，服务端认不出来，模型就只能看到空白图
  // ——尺寸能读出来是因为它来自 image_ori，但内容是空的。
  const fakeSession = {
    binding: { uid: '123456' },
    json: async () => ({
      upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'ST' },
      upload_host: 'imagex.example.com',
      service_id: 'svc',
    }),
  }

  // 只测 Commit 之后的组装逻辑：mock 掉三步网络调用
  const originalFetch = globalThis.fetch
  let call = 0
  globalThis.fetch = async (url) => {
    call++
    if (call === 1) {
      // ApplyImageUpload
      return Response.json({
        Result: {
          UploadAddress: {
            StoreInfos: [{ StoreUri: 'tos-cn-i-x/a.png', Auth: 'AUTH' }],
            UploadHosts: ['tos.example.com'],
            SessionKey: 'SESSION',
          },
        },
      })
    }
    if (call === 2) {
      // TOS 上传
      return Response.json({ code: 2000, message: 'Success' })
    }
    // CommitImageUpload
    return Response.json({
      Result: {
        Results: [{ Uri: 'tos-cn-i-x/a.png', UriStatus: 2000 }],
        PluginResult: [{ ImageUri: 'tos-cn-i-x/a.png', ImageWidth: 64, ImageHeight: 48, ImageFormat: 'png', ImageSize: 205 }],
      },
    })
  }

  try {
    const { uploadImage } = await import('../lib/image.mjs')
    const att = await uploadImage(fakeSession, { data: makePng(1, 1) })

    assert.equal(att.type, 1, 'type 必须是 1')
    assert.match(att.identifier, /^[0-9a-f-]{36}$/, 'identifier 是 uuid')
    assert.equal(att.upload_status, 1)
    assert.equal(att.progress, 100)
    assert.equal(att.parse_state, 0)
    assert.equal(att.review_state, 1)

    assert.ok(att.image, 'image 子对象必须存在')
    assert.equal(att.image.uri, 'tos-cn-i-x/a.png')
    assert.equal(att.image.image_ori.width, 64, '尺寸优先用服务端确认的值')
    assert.equal(att.image.image_ori.height, 48)
    assert.equal(att.image.image_ori.format, 'png')
    assert.deepEqual(att.image.image_ori.url_formats, {})

    // 旧字段不该再出现
    assert.equal(att.key, undefined, '不再返回扁平的 key 字段')
    assert.equal(att.mime, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('uploadFile 单片直传：走 resource_type=1，返回 type=3 AttachmentTypeFile 结构', async () => {
  const seen = []
  const fakeSession = {
    binding: { uid: '130221591781834' },
    json: async (path, body) => {
      seen.push({ step: 'prepare', path, body })
      return {
        upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'ST' },
        upload_host: 'imagex.example.com',
        service_id: 'ik7evvg4ik',
      }
    },
  }
  const originalFetch = globalThis.fetch
  const pdfBytes = Buffer.from('%PDF-1.4\nhello world\n')
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ step: 'fetch', url: String(url), method: init.method, headers: init.headers, body: init.body })
    if (String(url).includes('Action=ApplyImageUpload')) {
      return Response.json({
        Result: {
          UploadAddress: {
            StoreInfos: [{ StoreUri: 'tos-cn-i-ik7evvg4ik/doc.pdf', Auth: 'AUTH-PDF' }],
            UploadHosts: ['tos-hl-x.snssdk.com'],
            SessionKey: 'SESS-PDF',
          },
        },
      })
    }
    if (String(url).includes('tos-hl-x.snssdk.com')) {
      return Response.json({ code: 2000, message: 'Success' })
    }
    return Response.json({
      Result: {
        Results: [{ Uri: 'tos-cn-i-ik7evvg4ik/doc.pdf', UriStatus: 2000 }],
      },
    })
  }

  try {
    const { uploadFile } = await import('../lib/image.mjs')
    const att = await uploadFile(fakeSession, { data: pdfBytes, name: 'report.pdf', mime: 'application/pdf' })

    assert.equal(seen[0].path, '/alice/resource/prepare_upload')
    assert.deepEqual(seen[0].body, { tenant_id: '5', scene_id: '5', resource_type: 1 })
    assert.match(seen[1].url, /ServiceId=ik7evvg4ik/)
    assert.match(seen[1].url, /FileExtension=\.pdf/)
    assert.match(seen[1].url, new RegExp(`FileSize=${pdfBytes.length}`))
    assert.equal(seen[2].url, 'https://tos-hl-x.snssdk.com/upload/v1/tos-cn-i-ik7evvg4ik/doc.pdf')
    assert.equal(seen[2].headers['X-Storage-U'], '130221591781834')
    assert.equal(seen[2].headers['Content-CRC32'], _internal.crc32(pdfBytes))
    assert.deepEqual(JSON.parse(Buffer.from(seen[3].body).toString('utf8')), { SessionKey: 'SESS-PDF' })

    assert.equal(att.type, 3)
    assert.match(att.identifier, /^[0-9a-f-]{36}$/)
    assert.deepEqual(att.file, {
      uri: 'tos-cn-i-ik7evvg4ik/doc.pdf',
      url: '',
      file_type: 0,
      name: 'report.pdf',
      size: pdfBytes.length,
    })
    assert.equal(att.parse_state, 1)
    assert.equal(att.review_state, 1)
    assert.equal(att.upload_status, 1)
    assert.equal(att.progress, 100)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('uploadFile 超过 5MB 时走三阶段分片上传（init → transfer×2 → finish）', async () => {
  const big = Buffer.alloc(_internal.PART_SIZE + 64, 0x41)
  const tosCalls = []
  const fakeSession = {
    binding: { uid: '999' },
    json: async () => ({
      upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'ST' },
      upload_host: 'imagex.example.com',
      service_id: 'ik7evvg4ik',
    }),
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('Action=ApplyImageUpload')) {
      return Response.json({
        Result: {
          UploadAddress: {
            StoreInfos: [{ StoreUri: 'tos-cn-i-ik7evvg4ik/big.pdf', Auth: 'AUTH-BIG' }],
            UploadHosts: ['tos-hl-x.snssdk.com'],
            SessionKey: 'SESS-BIG',
          },
        },
      })
    }
    if (u.includes('tos-hl-x.snssdk.com')) {
      tosCalls.push({ url: u, headers: init.headers, body: init.body })
      if (u.includes('phase=init')) return Response.json({ code: 2000, data: { uploadid: 'up-123' } })
      return Response.json({ code: 2000, message: 'Success' })
    }
    return Response.json({ Result: { Results: [{ Uri: 'tos-cn-i-ik7evvg4ik/big.pdf' }] } })
  }

  try {
    const { uploadFile } = await import('../lib/image.mjs')
    const att = await uploadFile(fakeSession, { data: big, name: 'big.pdf' })
    assert.equal(att.type, 3)
    assert.equal(att.file.size, big.length)
    assert.equal(tosCalls.length, 4)
    assert.match(tosCalls[0].url, /uploadmode=part&phase=init/)
    assert.match(tosCalls[1].url, /uploadid=up-123&part_number=1&phase=transfer/)
    assert.equal(tosCalls[1].body.length, _internal.PART_SIZE)
    assert.match(tosCalls[2].url, /uploadid=up-123&part_number=2&phase=transfer/)
    assert.equal(tosCalls[2].body.length, 64)
    assert.match(tosCalls[3].url, /uploadmode=part&phase=finish&uploadid=up-123/)
    const expectedFinish = `1:${_internal.crc32(big.subarray(0, _internal.PART_SIZE))},2:${_internal.crc32(big.subarray(_internal.PART_SIZE))}`
    assert.equal(tosCalls[3].body, expectedFinish)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('loadFile 支持 data: URL、裸 base64 并拒绝空文件', async () => {
  const { loadFile } = await import('../lib/image-source.mjs')
  const a = await loadFile({ data: 'data:application/pdf;base64,JVBERi0xLjQ=', filename: 'a.pdf' })
  assert.equal(a.name, 'a.pdf')
  assert.equal(a.data.toString('utf8'), '%PDF-1.4')

  const b = await loadFile({ data: Buffer.from('hello txt').toString('base64'), filename: 'notes.txt' })
  assert.equal(b.name, 'notes.txt')
  assert.equal(b.data.toString('utf8'), 'hello txt')

  await assert.rejects(
    () => loadFile({ data: 'data:text/plain;base64,', filename: 'empty.txt' }),
    (err) => err.status === 400 && err.code === 'empty_file',
  )
})
