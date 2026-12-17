import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
    ApiForbiddenError,
    ApiUnknownError
} from '@/shared/errors'

import { reqFormWithProgress } from './client'

class FakeXMLHttpRequest {
    static instances = []

    constructor() {
        this.upload = {}
        this.status = 0
        this.responseText = ''
        this.withCredentials = false
        this.aborted = false
        FakeXMLHttpRequest.instances.push(this)
    }

    open(method, url) {
        this.method = method
        this.url = url
    }

    send(body) {
        this.body = body
    }

    abort() {
        this.aborted = true
        this.onabort?.()
    }

    respond(status, body) {
        this.status = status
        this.responseText = JSON.stringify(body)
        this.onload?.()
    }
}

describe('reqFormWithProgress', () => {
    beforeEach(() => {
        FakeXMLHttpRequest.instances = []
        vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it('posts the form, forwards upload progress and parses the JSON response', async () => {
        const onProgress = vi.fn()
        const form = new FormData()
        form.append('manifest', '[]')

        const promise = reqFormWithProgress('/api/v1/nodes/abc/batch', form, {
            onProgress
        })
        const xhr = FakeXMLHttpRequest.instances[0]

        expect(xhr.method).toBe('POST')
        expect(xhr.url).toContain('/api/v1/nodes/abc/batch')
        expect(xhr.withCredentials).toBe(true)
        expect(xhr.body).toBe(form)

        xhr.upload.onprogress({ loaded: 5, total: 10 })
        expect(onProgress).toHaveBeenCalledWith({ loaded: 5, total: 10 })

        xhr.respond(201, { message: 'batch properly done' })
        await expect(promise).resolves.toEqual({
            message: 'batch properly done'
        })
    })

    it('rejects with an AbortError when the signal is aborted', async () => {
        const controller = new AbortController()
        const promise = reqFormWithProgress(
            '/api/v1/nodes/abc/batch',
            new FormData(),
            { signal: controller.signal }
        )
        const xhr = FakeXMLHttpRequest.instances[0]

        controller.abort()

        expect(xhr.aborted).toBe(true)
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('maps an error status to the matching ApiError', async () => {
        vi.spyOn(globalThis.console, 'dir').mockImplementation(() => {})
        const promise = reqFormWithProgress(
            '/api/v1/nodes/abc/batch',
            new FormData()
        )
        const xhr = FakeXMLHttpRequest.instances[0]

        xhr.respond(403, { detail: { reason: 'Forbidden batch.' } })

        await expect(promise).rejects.toBeInstanceOf(ApiForbiddenError)
        await expect(promise).rejects.toMatchObject({
            message: 'Forbidden batch.'
        })
    })

    it('rejects with ApiUnknownError on a network error', async () => {
        const promise = reqFormWithProgress(
            '/api/v1/nodes/abc/batch',
            new FormData()
        )
        FakeXMLHttpRequest.instances[0].onerror()

        await expect(promise).rejects.toBeInstanceOf(ApiUnknownError)
    })
})
