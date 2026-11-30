'use strict'
// 极简流式 ZIP 写入器（store 模式，不压缩；媒体本身已压缩）。
//
// 用 data descriptor 支持“边读边写”：先写本地头，再流式写数据并算 CRC，
// 最后补数据描述符；中央目录在内存里累积（条目很少）。

const fs = require('fs')

const CRC_TABLE = (function () {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32Update(crc, chunk) {
  let value = crc
  for (let i = 0; i < chunk.length; i++) {
    value = CRC_TABLE[(value ^ chunk[i]) & 0xff] ^ (value >>> 8)
  }
  return value >>> 0
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date()
  const year = Math.max(1980, d.getFullYear())
  return {
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
  }
}

function u16(value) {
  const buffer = Buffer.alloc(2)
  buffer.writeUInt16LE(value & 0xffff, 0)
  return buffer
}

function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value >>> 0, 0)
  return buffer
}

class ZipWriter {
  constructor(stream) {
    this.stream = stream
    this.offset = 0
    this.central = []
    this.closed = false
  }

  async write(buffer) {
    if (this.closed) return
    this.offset += buffer.length
    if (!this.stream.write(buffer)) {
      await new Promise((resolve, reject) => {
        this.stream.once('drain', resolve)
        this.stream.once('error', reject)
      })
    }
  }

  localHeader(name, date) {
    const nameBuffer = Buffer.from(name, 'utf8')
    const stamp = dosDateTime(date)
    const header = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0x0808), // data descriptor + UTF-8
      u16(0), // store
      u16(stamp.time),
      u16(stamp.date),
      u32(0),
      u32(0),
      u32(0),
      u16(nameBuffer.length),
      u16(0),
      nameBuffer,
    ])
    return { header: header, nameBuffer: nameBuffer, stamp: stamp }
  }

  async addBuffer(name, buffer, date) {
    const local = this.localHeader(name, date)
    const offset = this.offset
    await this.write(local.header)
    const crc = crc32Update(0xffffffff, buffer) ^ 0xffffffff
    await this.write(buffer)
    await this.write(Buffer.concat([
      u32(0x08074b50),
      u32(crc >>> 0),
      u32(buffer.length),
      u32(buffer.length),
    ]))
    this.central.push({
      name: local.nameBuffer,
      flags: 0x0808,
      time: local.stamp.time,
      date: local.stamp.date,
      crc: crc >>> 0,
      size: buffer.length,
      offset: offset,
    })
  }

  async addFile(name, filePath, date) {
    const local = this.localHeader(name, date)
    const offset = this.offset
    await this.write(local.header)
    let crc = 0xffffffff
    let size = 0
    const stream = fs.createReadStream(filePath)
    try {
      for await (const chunk of stream) {
        crc = crc32Update(crc, chunk)
        size += chunk.length
        await this.write(chunk)
      }
    } finally {
      stream.destroy()
    }
    crc = (crc ^ 0xffffffff) >>> 0
    await this.write(Buffer.concat([
      u32(0x08074b50),
      u32(crc),
      u32(size),
      u32(size),
    ]))
    this.central.push({
      name: local.nameBuffer,
      flags: 0x0808,
      time: local.stamp.time,
      date: local.stamp.date,
      crc: crc,
      size: size,
      offset: offset,
    })
  }

  async addStream(name, stream, date) {
    const local = this.localHeader(name, date)
    const offset = this.offset
    await this.write(local.header)
    let crc = 0xffffffff
    let size = 0
    try {
      for await (const chunk of stream) {
        crc = crc32Update(crc, chunk)
        size += chunk.length
        await this.write(chunk)
      }
    } finally {
      if (stream && typeof stream.destroy === 'function') stream.destroy()
    }
    crc = (crc ^ 0xffffffff) >>> 0
    await this.write(Buffer.concat([
      u32(0x08074b50),
      u32(crc),
      u32(size),
      u32(size),
    ]))
    this.central.push({
      name: local.nameBuffer,
      flags: 0x0808,
      time: local.stamp.time,
      date: local.stamp.date,
      crc: crc,
      size: size,
      offset: offset,
    })
  }

  async finish() {
    if (this.closed) return
    const centralOffset = this.offset
    let centralSize = 0
    for (const entry of this.central) {
      const buffer = Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(entry.flags),
        u16(0),
        u16(entry.time),
        u16(entry.date),
        u32(entry.crc),
        u32(entry.size),
        u32(entry.size),
        u16(entry.name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(entry.offset),
        entry.name,
      ])
      centralSize += buffer.length
      await this.write(buffer)
    }
    await this.write(Buffer.concat([
      u32(0x06054b50),
      u16(0),
      u16(0),
      u16(this.central.length),
      u16(this.central.length),
      u32(centralSize),
      u32(centralOffset),
      u16(0),
    ]))
    this.closed = true
    this.stream.end()
  }
}

module.exports = { ZipWriter, crc32Update }
