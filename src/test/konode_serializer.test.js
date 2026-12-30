import { expect } from './utils'
import { Bookmark, Folder, ItemLocation } from '../lib/Tree'
import {
  konodePayloadToFolder,
  folderToKonodePayload,
  buildKonodePacket,
  parseKonodePacket,
} from '../lib/serializers/Konode'

describe('Konode serializer', function() {
  it('round-trips the browser roots through a Konode payload', function() {
    const root = new Folder({ id: 0, title: 'root', location: ItemLocation.SERVER })
    const bar = new Folder({ id: 'konode-bar', parentId: 0, title: 'Bookmarks bar', location: ItemLocation.SERVER })
    bar.children.push(new Bookmark({ id: 1, parentId: 'konode-bar', title: 'Example', url: 'https://example.com/', location: ItemLocation.SERVER }))
    const work = new Folder({ id: 2, parentId: 'konode-bar', title: 'Work', location: ItemLocation.SERVER })
    work.children.push(new Bookmark({ id: 3, parentId: 2, title: 'Docs', url: 'https://docs.example.com/', location: ItemLocation.SERVER }))
    bar.children.push(work)
    const other = new Folder({ id: 'konode-other', parentId: 0, title: 'Other bookmarks', location: ItemLocation.SERVER })
    other.children.push(new Bookmark({ id: 4, parentId: 'konode-other', title: 'Elsewhere', url: 'https://elsewhere.test/', location: ItemLocation.SERVER }))
    root.children.push(bar, other)

    const payload = folderToKonodePayload(root)
    expect(payload.tree).to.have.length(1)
    expect(payload.tree[0].title).to.equal('')
    expect(payload.tree[0].children.map(r => r.rootKind)).to.deep.equal(['bar', 'other'])
    expect(payload.tree[0].children[0].children[0].url).to.equal('https://example.com/')

    const back = konodePayloadToFolder(payload).tree
    expect(back.children.map(c => c.title)).to.deep.equal(['Bookmarks bar', 'Other bookmarks'])
    expect(back.children[0].children.map(c => c.title)).to.deep.equal(['Example', 'Work'])
    expect(back.children[0].children[1].children[0].url).to.equal('https://docs.example.com/')
    expect(back.children[1].children[0].url).to.equal('https://elsewhere.test/')
  })

  it('generates tombstones for URLs removed since the previous snapshot', function() {
    const before = new Folder({ id: 0, title: 'root', location: ItemLocation.SERVER })
    const bar = new Folder({ id: 'konode-bar', parentId: 0, title: 'Bookmarks bar', location: ItemLocation.SERVER })
    bar.children.push(
      new Bookmark({ id: 1, parentId: 'konode-bar', title: 'Keep', url: 'https://keep.test/', location: ItemLocation.SERVER }),
      new Bookmark({ id: 2, parentId: 'konode-bar', title: 'Gone', url: 'https://gone.test/', location: ItemLocation.SERVER })
    )
    before.children.push(bar)
    const prev = konodePayloadToFolder(folderToKonodePayload(before)).tree
    const previous = {
      urls: new Set(['https://keep.test/', 'https://gone.test/']),
      tombstones: [],
    }
    const after = konodePayloadToFolder(folderToKonodePayload(before)).tree
    after.children[0].children = after.children[0].children.filter(c => c.url !== 'https://gone.test/')
    const payload = folderToKonodePayload(after, previous)
    expect(payload.tombstones.map(t => t.url)).to.deep.equal(['https://gone.test/'])
    expect(prev.children[0].children).to.have.length(2)
  })

  it('builds and parses plaintext and encrypted packets', async function() {
    const root = new Folder({ id: 0, title: 'root', location: ItemLocation.SERVER })
    const bar = new Folder({ id: 'konode-bar', parentId: 0, title: 'Bookmarks bar', location: ItemLocation.SERVER })
    bar.children.push(new Bookmark({ id: 1, parentId: 'konode-bar', title: 'A', url: 'https://a.test/', location: ItemLocation.SERVER }))
    root.children.push(bar)

    const plainText = await buildKonodePacket(root, { deviceId: 'floccus-test', deviceLabel: 'Test' })
    const plainPacket = JSON.parse(plainText)
    expect(plainPacket.data_type).to.equal('bookmarks')
    expect(plainPacket.encrypted).to.equal(false)
    const plainParsed = await parseKonodePacket(plainPacket)
    expect(plainParsed.previous.urls.has('https://a.test/')).to.equal(true)

    const encryptedText = await buildKonodePacket(root, { deviceId: 'floccus-test', passphrase: 'correct horse battery' })
    const encryptedPacket = JSON.parse(encryptedText)
    expect(encryptedPacket.encrypted).to.equal(true)
    const encryptedParsed = await parseKonodePacket(encryptedPacket, 'correct horse battery')
    expect(encryptedParsed.previous.urls.has('https://a.test/')).to.equal(true)
    let failed = false
    try {
      await parseKonodePacket(encryptedPacket, 'wrong passphrase')
    } catch (e) {
      failed = true
    }
    expect(failed).to.equal(true)
  })
})
