import { reqFormWithProgress } from '@/shared/api/client'

export const OCTET_STREAM_MIME_TYPE = 'application/octet-stream'

/**
 * Returns the MIME type sent to the batch endpoint. Files without a browser
 * type are uploaded as `application/octet-stream`, matching the backend's
 * required mimetype validation.
 * @param {File} file
 * @returns {string}
 */
export function documentMimeType(file) {
    return file?.type || OCTET_STREAM_MIME_TYPE
}

/**
 * Builds the JSON manifest expected by `POST /api/v1/nodes/{nodeID}/batch`.
 * Each entry maps one uploaded file part by its full relative path.
 * @param {Array<{ relativePath: string, file: File }>} entries
 */
export function buildBatchManifest(entries) {
    return entries.map(({ relativePath, file }) => ({
        relative_path: relativePath,
        mimetype: documentMimeType(file),
        expected_size_bytes: file.size
    }))
}

/**
 * Builds the multipart body for the batch endpoint: the manifest first, then
 * one `files` part per entry with the full relative path as its filename.
 * @param {Array<{ relativePath: string, file: File }>} entries
 * @returns {FormData}
 */
export function buildBatchFormData(entries) {
    const form = new FormData()
    form.append('manifest', JSON.stringify(buildBatchManifest(entries)))

    for (const { relativePath, file } of entries) {
        const mimetype = documentMimeType(file)
        const uploadFile =
            file.type === mimetype
                ? file
                : new File([file], file.name, { type: mimetype })

        form.append('files', uploadFile, relativePath)
    }

    return form
}

/**
 * Uploads a folder tree in one request using the backend batch endpoint.
 * @param {string} parentId destination folder node ID
 * @param {Array<{ relativePath: string, file: File }>} entries
 * @param {{ signal?: AbortSignal, onProgress?: (progress: { loaded: number, total: number }) => void }} [options]
 * @returns {Promise<{ message: string }>}
 */
export async function apiUploadNodeTree(parentId, entries, options = {}) {
    const form = buildBatchFormData(entries)
    return await reqFormWithProgress(
        `/api/v1/nodes/${parentId}/batch`,
        form,
        options
    )
}
