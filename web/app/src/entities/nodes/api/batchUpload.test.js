import { beforeEach, describe, expect, it, vi } from 'vitest'

const { reqFormWithProgress } = vi.hoisted(() => ({
    reqFormWithProgress: vi.fn()
}))

vi.mock('@/shared/api/client', () => ({ reqFormWithProgress }))

import {
    apiUploadNodeTree,
    buildBatchFormData,
    buildBatchManifest,
    documentMimeType,
    OCTET_STREAM_MIME_TYPE
} from './batchUpload'

const entries = [
    {
        relativePath: 'Root/note.txt',
        file: new File(['hello'], 'note.txt', { type: 'text/plain' })
    },
    {
        relativePath: 'Root/raw.bin',
        file: new File([new Uint8Array([1, 2])], 'raw.bin')
    }
]

describe('batchUpload', () => {
    beforeEach(() => {
        reqFormWithProgress.mockReset()
        reqFormWithProgress.mockResolvedValue({ message: 'batch properly done' })
    })

    it('falls back to application/octet-stream when the file has no MIME type', () => {
        expect(documentMimeType(entries[0].file)).toBe('text/plain')
        expect(documentMimeType(entries[1].file)).toBe(
            OCTET_STREAM_MIME_TYPE
        )
    })

    it('builds the manifest with relative paths, MIME types and sizes', () => {
        expect(buildBatchManifest(entries)).toEqual([
            {
                relative_path: 'Root/note.txt',
                mimetype: 'text/plain',
                expected_size_bytes: 5
            },
            {
                relative_path: 'Root/raw.bin',
                mimetype: 'application/octet-stream',
                expected_size_bytes: 2
            }
        ])
    })

    it('builds the multipart body in manifest and file order', () => {
        const form = buildBatchFormData(entries)
        const manifest = JSON.parse(form.get('manifest'))
        const files = form.getAll('files')

        expect(manifest).toEqual(buildBatchManifest(entries))
        expect(files).toHaveLength(2)
        expect(files.map(file => file.name)).toEqual([
            'Root/note.txt',
            'Root/raw.bin'
        ])
        expect(files.map(file => file.type)).toEqual([
            'text/plain',
            'application/octet-stream'
        ])
    })

    it('posts the multipart form to the batch endpoint with its options', async () => {
        const options = {
            signal: new AbortController().signal,
            onProgress: vi.fn()
        }

        await expect(
            apiUploadNodeTree('parent-1', entries, options)
        ).resolves.toEqual({ message: 'batch properly done' })

        expect(reqFormWithProgress).toHaveBeenCalledTimes(1)
        const [path, form, passedOptions] = reqFormWithProgress.mock.calls[0]
        expect(path).toBe('/api/v1/nodes/parent-1/batch')
        expect(form).toBeInstanceOf(FormData)
        expect(form.get('manifest')).toBeTruthy()
        expect(form.getAll('files')).toHaveLength(2)
        expect(passedOptions).toBe(options)
    })
})
