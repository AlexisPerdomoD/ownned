import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { planFolderUpload, useUploadFolder } from './useUploadFolder'

const { apiUploadNodeTree } = vi.hoisted(() => ({
    apiUploadNodeTree: vi.fn()
}))

vi.mock('@/entities/nodes/api', () => ({
    apiUploadNodeTree
}))

const rootId = '550e8400-e29b-41d4-a716-446655440000'

const abortError = () => new DOMException('Aborted', 'AbortError')

const makeFile = (content, name, relativePath) => {
    const upload = new File([content], name, {
        type: 'text/plain',
        lastModified: 1
    })
    upload.webkitRelativePath = relativePath
    return upload
}

const statusesByPath = uploader =>
    Object.fromEntries(
        uploader.items().map(item => [item.relativePath, item.status])
    )

describe('useUploadFolder', () => {
    beforeEach(() => {
        apiUploadNodeTree.mockReset()
        apiUploadNodeTree.mockResolvedValue({ message: 'batch properly done' })
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('uploads the folder tree in one batch request', async () => {
        const settled = vi.fn()
        const uploader = useUploadFolder(
            () => rootId,
            () => [],
            settled
        )
        const files = [
            makeFile('one', 'one.txt', 'Root/one.txt'),
            makeFile('two', 'two.txt', 'Root/Nested/two.txt')
        ]

        await expect(uploader.start(files)).resolves.toBe(true)

        expect(apiUploadNodeTree).toHaveBeenCalledTimes(1)
        const [parentId, entries] = apiUploadNodeTree.mock.calls[0]
        expect(parentId).toBe(rootId)
        expect(entries.map(entry => entry.relativePath)).toEqual([
            'Root/one.txt',
            'Root/Nested/two.txt'
        ])
        expect(entries.map(entry => entry.file.name)).toEqual([
            'one.txt',
            'two.txt'
        ])
        expect(statusesByPath(uploader)).toEqual({
            Root: 'completed',
            'Root/Nested': 'completed',
            'Root/one.txt': 'completed',
            'Root/Nested/two.txt': 'completed'
        })
        expect(uploader.progress()).toMatchObject({
            total: 4,
            completed: 4,
            current: 4,
            active: 0,
            failed: 0,
            cancelled: 0
        })
        expect(uploader.failedItems()).toHaveLength(0)
        expect(uploader.error()).toBe(null)
        expect(uploader.uploading()).toBe(false)
        expect(settled).toHaveBeenCalledTimes(1)
    })

    it('reserves unique names against existing children before building the manifest', async () => {
        const uploader = useUploadFolder(
            () => rootId,
            () => [{ name: 'one.txt' }]
        )
        const files = [
            makeFile('one', 'one.txt', 'one.txt'),
            makeFile('two', 'two.txt', 'Root/two.txt')
        ]

        await expect(uploader.start(files)).resolves.toBe(true)

        const [, entries] = apiUploadNodeTree.mock.calls[0]
        expect(entries.map(entry => entry.relativePath)).toEqual([
            'one (1).txt',
            'Root/two.txt'
        ])
        expect(entries[0].file.name).toBe('one (1).txt')
        expect(entries[0].file.type).toBe('text/plain')

        const renamed = uploader
            .items()
            .find(item => item.id === 'file:one.txt')
        expect(renamed.relativePath).toBe('one.txt')
        expect(renamed.uploadName).toBe('one (1).txt')
        expect(renamed.uploadRelativePath).toBe('one (1).txt')
    })

    it('marks the whole batch failed and retries it once on failure', async () => {
        const consoleError = vi
            .spyOn(globalThis.console, 'error')
            .mockImplementation(() => {})
        apiUploadNodeTree
            .mockRejectedValueOnce(new Error('Temporary upload failure.'))
            .mockResolvedValueOnce({ message: 'batch properly done' })

        const uploader = useUploadFolder(
            () => rootId,
            () => []
        )
        const file = makeFile('one', 'one.txt', 'Root/one.txt')

        await expect(uploader.start([file])).resolves.toBe(false)

        expect(consoleError).toHaveBeenCalledTimes(1)
        expect(uploader.error()).toBe('Temporary upload failure.')
        expect(statusesByPath(uploader)).toEqual({
            Root: 'failed',
            'Root/one.txt': 'failed'
        })
        expect(uploader.failedItems()).toHaveLength(2)
        expect(uploader.failedItems()[0].error).toBe(
            'Temporary upload failure.'
        )
        expect(uploader.progress()).toMatchObject({
            total: 2,
            failed: 2,
            completed: 0
        })
        expect(uploader.retryItems()).toHaveLength(2)

        await expect(uploader.retryFailed()).resolves.toBe(true)

        expect(apiUploadNodeTree).toHaveBeenCalledTimes(2)
        expect(apiUploadNodeTree.mock.calls[1][1][0].relativePath).toBe(
            'Root/one.txt'
        )
        expect(uploader.error()).toBe(null)
        expect(uploader.failedItems()).toHaveLength(0)
        expect(uploader.progress()).toMatchObject({
            total: 2,
            completed: 2,
            failed: 0
        })
        expect(statusesByPath(uploader)).toEqual({
            Root: 'completed',
            'Root/one.txt': 'completed'
        })
    })

    it('aborts the batch request and leaves every item cancelled and retryable', async () => {
        let markUploadStarted
        const uploadStarted = new Promise(resolve => {
            markUploadStarted = resolve
        })
        apiUploadNodeTree.mockImplementationOnce(
            (_parentId, _entries, { signal } = {}) =>
                new Promise((_resolve, reject) => {
                    markUploadStarted()
                    signal.addEventListener(
                        'abort',
                        () => reject(abortError()),
                        { once: true }
                    )
                })
        )

        const uploader = useUploadFolder(
            () => rootId,
            () => []
        )
        const files = [
            makeFile('one', 'one.txt', 'Root/one.txt'),
            makeFile('two', 'two.txt', 'Root/Nested/two.txt')
        ]

        const started = uploader.start(files)
        await uploadStarted
        uploader.cancel()
        await started

        expect(apiUploadNodeTree).toHaveBeenCalledTimes(1)
        expect(uploader.cancelled()).toBe(true)
        expect(uploader.uploading()).toBe(false)
        expect(uploader.error()).toBe(null)
        expect(statusesByPath(uploader)).toEqual({
            Root: 'cancelled',
            'Root/Nested': 'cancelled',
            'Root/one.txt': 'cancelled',
            'Root/Nested/two.txt': 'cancelled'
        })
        expect(uploader.progress()).toMatchObject({
            total: 4,
            completed: 0,
            cancelled: 4,
            current: 4,
            queued: 0,
            retryable: 4
        })
        expect(
            uploader
                .retryItems()
                .map(item => item.relativePath)
                .sort()
        ).toEqual([
            'Root',
            'Root/Nested',
            'Root/Nested/two.txt',
            'Root/one.txt'
        ])

        await expect(uploader.retryFailed()).resolves.toBe(true)
        expect(apiUploadNodeTree).toHaveBeenCalledTimes(2)
        expect(uploader.cancelled()).toBe(false)
        expect(statusesByPath(uploader)).toEqual({
            Root: 'completed',
            'Root/Nested': 'completed',
            'Root/one.txt': 'completed',
            'Root/Nested/two.txt': 'completed'
        })
    })

    it('maps upload progress to file statuses in manifest order', async () => {
        let markUploadStarted
        const uploadStarted = new Promise(resolve => {
            markUploadStarted = resolve
        })
        let resolveUpload
        let uploadOptions
        apiUploadNodeTree.mockImplementationOnce((_parentId, _entries, options) => {
            uploadOptions = options
            markUploadStarted()
            return new Promise(resolve => {
                resolveUpload = resolve
            })
        })

        const uploader = useUploadFolder(
            () => rootId,
            () => []
        )
        const files = [
            makeFile('one!', 'one.txt', 'Root/one.txt'),
            makeFile('second', 'two.txt', 'Root/two.txt')
        ]

        const started = uploader.start(files)
        await uploadStarted

        uploadOptions.onProgress({ loaded: 5, total: 10 })
        expect(statusesByPath(uploader)).toEqual({
            Root: 'uploading',
            'Root/one.txt': 'completed',
            'Root/two.txt': 'uploading'
        })
        expect(uploader.progress()).toMatchObject({
            total: 3,
            completed: 1,
            active: 2,
            current: 1
        })

        uploadOptions.onProgress({ loaded: 12, total: 12 })
        expect(statusesByPath(uploader)).toEqual({
            Root: 'uploading',
            'Root/one.txt': 'completed',
            'Root/two.txt': 'completed'
        })
        expect(uploader.progress()).toMatchObject({
            total: 3,
            completed: 2,
            active: 1,
            current: 2
        })

        resolveUpload({ message: 'batch properly done' })
        await expect(started).resolves.toBe(true)
        expect(statusesByPath(uploader)).toEqual({
            Root: 'completed',
            'Root/one.txt': 'completed',
            'Root/two.txt': 'completed'
        })
    })
})

const file = (name, webkitRelativePath) => ({ name, webkitRelativePath })

describe('planFolderUpload', () => {
    const planTotal = plan => plan.folders.length + plan.files.length

    it('deduplicates paths and orders directories parent-first', () => {
        const plan = planFolderUpload([
            file('one.txt', 'Root/a/b/one.txt'),
            file('two.txt', 'Root/a/two.txt'),
            file('one.txt', 'Root/a/b/one.txt')
        ])

        expect(plan.folders.map(folder => folder.path)).toEqual([
            'Root',
            'Root/a',
            'Root/a/b'
        ])
        expect(plan.files.map(item => item.path)).toEqual([
            'Root/a/b/one.txt',
            'Root/a/two.txt'
        ])
        expect(planTotal(plan)).toBe(5)
        expect(
            [...plan.folders, ...plan.files].every(
                item => item.status === 'queued'
            )
        ).toBe(true)
    })

    it('does not impose frontend depth or element-count limits', () => {
        const deepPath = `${Array.from({ length: 25 }, (_, i) => `d${i}`).join('/')}/file.txt`
        const files = Array.from({ length: 125 }, (_, i) =>
            file(`f${i}.txt`, `Root/f${i}.txt`)
        )
        files.push(file('file.txt', deepPath))

        const plan = planFolderUpload(files)

        expect(plan.files).toHaveLength(126)
        expect(plan.folders).toHaveLength(26)
        expect(planTotal(plan)).toBe(152)
    })

    it('normalizes slash separators and accepts files at the destination root', () => {
        const plan = planFolderUpload([
            file('loose.txt', 'loose.txt'),
            file('deep.txt', 'Top\\Nested\\deep.txt')
        ])

        expect(plan.folders.map(folder => folder.path)).toEqual([
            'Top',
            'Top/Nested'
        ])
        expect(plan.files[0].parentPath).toBe('')
        expect(plan.files[1].parentPath).toBe('Top/Nested')
    })
})
