/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import Utils from "../common/utils";
import IdeaException from "../common/exceptions";

export interface JobTemplatesServiceProps {

}

export interface JobTemplate {
    id?: string
    title?: string
    description?: string
    template_data: string
    created_on?: number
    updated_on?: number
}

// Templates live in this browser's localStorage under STORAGE_KEY, as an object keyed by id.
// shortcut: localStorage holds about 5 MB per origin, move to IndexedDB if templates outgrow it.
export const STORAGE_KEY = 'idea.job-templates'
// set while an earlier release's templates are still to be copied, so saving a new one does not end the copy
const PENDING_KEY = `${STORAGE_KEY}.migration-pending`

type Templates = Record<string, JobTemplate>

/**
 * Earlier releases kept templates in IndexedDB (database local-db v1, store job_templates).
 * Resolves with what that store holds, or nothing when this browser never created it.
 */
function readIndexedDbTemplates(): Promise<JobTemplate[]> {
    if (typeof indexedDB === 'undefined') {
        return Promise.resolve([])
    }
    return new Promise((resolve, reject) => {
        const open = indexedDB.open('local-db', 1)
        let absent = false
        // no database yet: abort, so that opening it creates nothing
        open.onupgradeneeded = () => {
            absent = true
            open.transaction?.abort()
        }
        // any other failure is not an empty store: the next load tries again
        open.onerror = () => absent ? resolve([]) : reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            if (!db.objectStoreNames.contains('job_templates')) {
                db.close()
                resolve([])
                return
            }
            const all = db.transaction('job_templates', 'readonly').objectStore('job_templates').getAll()
            all.onsuccess = () => {
                db.close()
                resolve(all.result)
            }
            all.onerror = () => {
                db.close()
                reject(all.error)
            }
        }
    })
}

class JobTemplatesService {

    private readonly props: JobTemplatesServiceProps
    private readonly ready: Promise<void>

    constructor(props: JobTemplatesServiceProps) {
        this.props = props
        this.ready = this.initialize()
    }

    /** Copies the templates of an earlier release into localStorage, once. */
    async initialize() {
        if (localStorage.getItem(STORAGE_KEY) != null && localStorage.getItem(PENDING_KEY) == null) {
            return
        }
        let migrated: JobTemplate[] = []
        try {
            migrated = await readIndexedDbTemplates()
        } catch (error) {
            console.error('job templates of an earlier release could not be read', error)
            localStorage.setItem(PENDING_KEY, '1')
            return
        }
        this.save({...Object.fromEntries(migrated.map(template => [template.id!, template])), ...this.load()})
        localStorage.removeItem(PENDING_KEY)
    }

    private load(): Templates {
        return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    }

    private save(templates: Templates) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(templates))
    }

    private notFound(id: string): IdeaException {
        return new IdeaException({
            errorCode: 'JOB_TEMPLATE_NOT_FOUND',
            message: `Job Template not found for id: ${id}`
        })
    }

    async createJobTemplate(jobTemplate: JobTemplate): Promise<JobTemplate> {
        await this.ready
        const created = {
            id: Utils.getUUID(),
            title: jobTemplate.title,
            description: jobTemplate.description,
            template_data: jobTemplate.template_data,
            created_on: new Date().getTime(),
            updated_on: new Date().getTime()
        }
        this.save({...this.load(), [created.id]: created})
        return created
    }

    async updateJobTemplate(jobTemplate: JobTemplate): Promise<JobTemplate> {
        await this.ready
        if (jobTemplate.id == null || Utils.isEmpty(jobTemplate.id)) {
            throw new IdeaException({
                errorCode: 'INVALID_PARAMS',
                message: 'id is required'
            })
        }
        const templates = this.load()
        const existing = templates[jobTemplate.id]
        if (!existing) {
            throw this.notFound(jobTemplate.id)
        }
        const updated = {
            id: existing.id,
            title: (jobTemplate.title) ? jobTemplate.title : existing.title,
            description: (jobTemplate.description) ? jobTemplate.description : existing.description,
            template_data: (jobTemplate.template_data) ? jobTemplate.template_data : existing.template_data,
            created_on: existing.created_on,
            updated_on: new Date().getTime()
        }
        this.save({...templates, [jobTemplate.id]: updated})
        return updated
    }

    async getJobTemplate(id: string): Promise<JobTemplate> {
        await this.ready
        const template = this.load()[id]
        if (!template) {
            throw this.notFound(id)
        }
        return template
    }

    async deleteJobTemplate(id: string): Promise<boolean> {
        await this.ready
        const templates = this.load()
        delete templates[id]
        this.save(templates)
        return true
    }

    async listJobTemplates(): Promise<JobTemplate[]> {
        await this.ready
        return Object.values(this.load())
    }
}

export default JobTemplatesService
