import { createSignal } from 'solid-js'

import { apiUploadNodeTree } from '@/entities/nodes/api'
import { APP_MODE } from '@/shared/config/env'
import { getErrorMessage } from '@/shared/errors'

import { uniqueFileName } from './naming'

export const TOAST_CODE_FOLDER_UPLOAD = 'TOAST_CODE_FOLDER_UPLOAD'

/**
 * @typedef {{
 * folders: Array<{
 * id: string,
 * type: 'folder',
 * path: string,
 * parentPath: string,
 * relativePath: string,
 * name: string,
 * depth: number,
 * status: string,
 * error?: string }>,
 * files: Array<{
 * id: string,
 * type: 'file',
 * path: string,
 * parentPath: string,
 * relativePath: string,
 * file: File | null,
 * uploadName?: string,
 * uploadRelativePath?: string,
 * status: string,
 * error?: string }> }} PreparedPlan
 */

/**
 * Builds a deduplicated, parent-first directory plan from a directory input.
 * The client intentionally does not cap depth, element count, or total bytes.
 * @param {File[]} files
 * @returns {PreparedPlan}
 */
export function planFolderUpload(files) {
    /** @type {Map<string, PreparedPlan['folders'][number]>} */
    const folders = new Map()
    /** @type {Map<string, PreparedPlan['files'][number]>} */
    const plannedFiles = new Map()

    for (const file of files) {
        const relativePath = String(file.webkitRelativePath)
            .replaceAll('\\', '/')
            .split('/')
            .filter(Boolean)
            .join('/')

        if (!relativePath) continue

        const parts = relativePath.split('/')
        const directoryParts = parts.slice(0, -1)

        for (let index = 0; index < directoryParts.length; index += 1) {
            const path = directoryParts.slice(0, index + 1).join('/')
            const parentPath = directoryParts.slice(0, index).join('/')
            if (!folders.has(path)) {
                folders.set(path, {
                    id: `folder:${path}`,
                    path,
                    type: 'folder',
                    relativePath: path,
                    parentPath,
                    name: directoryParts[index],
                    depth: index + 1,
                    status: 'queued'
                })
            }
        }

        if (!plannedFiles.has(relativePath)) {
            plannedFiles.set(relativePath, {
                id: `file:${relativePath}`,
                path: relativePath,
                type: 'file',
                relativePath,
                parentPath: directoryParts.join('/'),
                file,
                status: 'queued'
            })
        }
    }

    return {
        folders: Array.from(folders.values()),
        files: Array.from(plannedFiles.values())
    }
}

const isAbortError = cause =>
    cause instanceof Error && cause.name === 'AbortError'

const renameFile = (file, name) =>
    new File([file], name, { type: file.type })

/**
 * Resolves unique upload names and builds the batch entries for a plan.
 * Folders are implied by each entry's relative path. Existing destination
 * children only affect files placed directly in the destination folder.
 * @param {PreparedPlan} plan
 * @param {Array<{ name?: string }>} [existingChildren]
 */
export function prepareBatchUpload(plan, existingChildren = []) {
    /** @type {Map<string, Set<string>>} */
    const takenNamesByParent = new Map()

    const namesFor = parentPath => {
        let names = takenNamesByParent.get(parentPath)
        if (!names) {
            names = new Set()
            takenNamesByParent.set(parentPath, names)
        }
        return names
    }

    for (const child of existingChildren ?? []) {
        if (child?.name) namesFor('').add(child.name)
    }

    const folders = [...plan.folders]
        .sort((a, b) => a.depth - b.depth)
        .map(folder => {
            namesFor(folder.parentPath).add(folder.name)
            namesFor(folder.path)
            return folder
        })

    const files = plan.files.map(item => {
        const names = namesFor(item.parentPath)
        const uploadName = uniqueFileName(item.file.name, names)
        names.add(uploadName)

        const uploadFile =
            uploadName === item.file.name
                ? item.file
                : renameFile(item.file, uploadName)
        const uploadRelativePath = [item.parentPath, uploadName]
            .filter(Boolean)
            .join('/')

        return {
            ...item,
            file: uploadFile,
            uploadName,
            uploadRelativePath
        }
    })

    return {
        folders,
        files,
        entries: files.map(item => ({
            relativePath: item.uploadRelativePath,
            file: item.file
        }))
    }
}

/**
 * Directory upload backed by one batch request.
 *
 * All nodes and documents are created by the server in a single operation;
 * cancellation aborts the request and leaves every item retryable as one
 * batch. Progress maps uploaded bytes to each file item in manifest order.
 * @param {() => string} getParentId
 * @param {() => import('@/entities/nodes').Node[] | null} [getExistingChildren]
 * @param {() => void} [onSettled]
 */
export function useUploadFolder(
    getParentId,
    getExistingChildren = () => [],
    onSettled
) {
    /** @type {ReturnType<typeof createSignal<PreparedPlan>>} */
    const [plan, setPlan] = createSignal({ folders: [], files: [] })

    const [uploading, setUploading] = createSignal(false)
    const [cancelled, setCancelled] = createSignal(false)

    /** @type {ReturnType<typeof createSignal<string | null>>} */
    const [error, setError] = createSignal(null)
    const [miliseconds, setMiliseconds] = createSignal(0)

    /** @type {ReturnType<typeof createSignal<{status: 'idle' | 'planning' | 'uploading files' | 'stopped', miliseconds: number }>>} */
    const [currentStep, setCurrentStep] = createSignal({
        status: 'idle',
        miliseconds: 0
    })

    /** @type {AbortController | null} */
    let activeController = null
    /** @type {number | null} */
    let startMilisecs = null
    /** @type {Array<{ relativePath: string, file: File }>} */
    let batchEntries = []
    /** @type {Map<string, number>} */
    let progressEnds = new Map()

    const items = () => [...plan().folders, ...plan().files]

    const isRetryiable = item =>
        item.status === 'failed' ||
        item.status === 'cancelled' ||
        item.status === 'queued'

    const retryItems = () => items().filter(isRetryiable)
    const failedItems = () => items().filter(item => item.status === 'failed')

    const progress = () => {
        const counts = {
            completed: 0,
            failed: 0,
            cancelled: 0,
            queued: 0,
            uploading: 0
        }
        for (const item of items()) {
            counts[item.status] = (counts[item.status] ?? 0) + 1
        }

        const current = counts.completed + counts.failed + counts.cancelled
        return {
            total: items().length,
            completed: counts.completed,
            failed: counts.failed,
            cancelled: counts.cancelled,
            active: counts.uploading,
            current,
            queued: counts.queued,
            retryable: counts.failed + counts.cancelled + counts.queued
        }
    }

    const applyUploadProgress = loaded => {
        setPlan(prev => {
            let currentFound = false
            const files = prev.files.map(item => {
                const end = progressEnds.get(item.id)
                if (end === undefined) return item

                if (loaded >= end) {
                    return { ...item, status: 'completed' }
                }

                if (!currentFound) {
                    currentFound = true
                    return { ...item, status: 'uploading' }
                }

                return { ...item, status: 'queued' }
            })

            return { ...prev, files }
        })
    }

    const markAll = (status, extra = {}) => {
        setPlan(prev => ({
            folders: prev.folders.map(item => ({ ...item, status, ...extra })),
            files: prev.files.map(item => ({ ...item, status, ...extra }))
        }))
    }

    const cancel = () => {
        if (!uploading()) return
        setCancelled(true)
        activeController?.abort()
    }

    const clear = () => {
        if (uploading()) return
        setPlan({ folders: [], files: [] })
        setCancelled(false)
        setError(null)
        batchEntries = []
        progressEnds = new Map()
        activeController = null
        startMilisecs = null
        setMiliseconds(0)
        setCurrentStep({ status: 'idle', miliseconds: 0 })
    }

    const execute = async parentId => {
        setCurrentStep({
            status: 'uploading files',
            miliseconds: performance.now() - startMilisecs
        })
        setPlan(prev => ({
            folders: prev.folders.map(item => ({
                ...item,
                status: 'uploading'
            })),
            files: prev.files.map((item, index) => ({
                ...item,
                status: index === 0 ? 'uploading' : 'queued'
            }))
        }))

        try {
            await apiUploadNodeTree(parentId, batchEntries, {
                signal: activeController?.signal,
                onProgress: event => {
                    if (!uploading()) return
                    applyUploadProgress(Number(event?.loaded ?? 0))
                }
            })

            batchEntries = []
            setPlan(prev => ({
                folders: prev.folders.map(item => ({
                    ...item,
                    status: 'completed'
                })),
                files: prev.files.map(item => ({
                    ...item,
                    status: 'completed',
                    file: null
                }))
            }))
            return true
        } catch (cause) {
            if (isAbortError(cause)) {
                setCancelled(true)
                markAll('cancelled')
                return false
            }

            const message = getErrorMessage(cause, 'Folder upload failed.')
            if (APP_MODE === 'local') {
                globalThis.console.error(cause)
            }
            setError(message)
            markAll('failed', { error: message })
            return false
        }
    }

    const run = async parentId => {
        try {
            return await execute(parentId)
        } finally {
            const end =
                startMilisecs === null
                    ? 0
                    : performance.now() - startMilisecs
            setUploading(false)
            activeController = null
            startMilisecs = null
            setMiliseconds(end)
            setCurrentStep({ status: 'stopped', miliseconds: end })
            onSettled?.()
        }
    }

    /** @param {File[]} files */
    const start = async files => {
        if (uploading()) return false

        const parentId = getParentId()
        if (!parentId) {
            setError('No destination folder selected.')
            return false
        }

        startMilisecs = performance.now()
        setUploading(true)
        setCancelled(false)
        setError(null)
        setMiliseconds(0)
        setCurrentStep({ status: 'planning', miliseconds: 0 })

        const planned = planFolderUpload(files)
        if (planned.folders.length + planned.files.length === 0) {
            setError('The selected directory contains no uploadable files.')
            setUploading(false)
            setCurrentStep({ status: 'idle', miliseconds: 0 })
            startMilisecs = null
            return false
        }

        const prepared = prepareBatchUpload(
            planned,
            getExistingChildren() ?? []
        )
        batchEntries = prepared.entries
        progressEnds = new Map()
        let cumulative = 0
        for (const item of prepared.files) {
            cumulative += item.file?.size ?? 0
            progressEnds.set(item.id, cumulative)
        }

        setPlan({ folders: prepared.folders, files: prepared.files })
        activeController = new AbortController()
        return run(parentId)
    }

    const retryFailed = () => {
        if (uploading() || !retryItems().length) return false

        const parentId = getParentId()
        if (!parentId) {
            setError('No destination folder selected.')
            return false
        }

        startMilisecs = performance.now()
        setUploading(true)
        setCancelled(false)
        setError(null)
        setMiliseconds(0)
        setCurrentStep({ status: 'idle', miliseconds: 0 })
        setPlan(prev => ({
            folders: prev.folders.map(item => ({
                ...item,
                status: 'queued',
                error: undefined
            })),
            files: prev.files.map(item => ({
                ...item,
                status: 'queued',
                error: undefined
            }))
        }))
        activeController = new AbortController()
        return run(parentId)
    }

    return {
        items,
        uploading,
        cancelled,
        error,
        progress,
        failedItems,
        retryItems,
        start,
        retryFailed,
        cancel,
        clear,
        miliseconds,
        currentStep
    }
}
