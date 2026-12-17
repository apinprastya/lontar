import { FormEvent, KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { EngineBadge } from '../../components/EngineLogo'
import { errorMessage } from '../../lib/errors'
import { hostKeyInfo, type HostKeyInfo } from '../../lib/hostkey'
import { SAFE_MODES, type SafeMode } from '../edits/types'
import { matchesShortcut, shortcutLabel } from '../../lib/mod'
import HostKeyDialog from './HostKeyDialog'
import JumpHosts, { afterSave, hopSecrets, toHopDrafts, toHops, validateHops, type HopDraft, type HopErrors } from './JumpHosts'
import { dialogApi, type FileFilter } from './dialogApi'
import {
  AI_ACCESS,
  CLOUD_SQL_IP_TYPES,
  Connection,
  DriverInfo,
  EXTRA_COLORS,
  KIND_LABELS,
  Kind,
  TAGS,
  Tag,
  connectionColor,
  effectiveAIAccess,
  isFileBased,
  sslModes,
  validCloudSQLInstance,
  type AIAccess,
  type CloudSQLIPType,
  type SSHAuthMethod,
  type SSLMode,
  type Secrets,
} from './types'

export interface ConnectionFormProps {
  /** Connection to edit; undefined creates a new one. */
  initial?: Connection
  drivers: DriverInfo[]
  platform?: string
  onSave(c: Connection, secrets: Secrets): Promise<Connection>
  onTest(c: Connection, secrets: Secrets): Promise<string>
  /** Called after Save when the user chose Connect. */
  onConnect(c: Connection): Promise<unknown> | void
  onClose(): void
  /** Trusts an unknown SSH host key (Test asks first). */
  onTrustHostKey?(info: HostKeyInfo): Promise<void>
  /** Native file picker; resolves "" when cancelled. */
  pickFile?(title: string, filters: FileFilter[]): Promise<string>
}

interface Draft {
  name: string
  kind: Kind
  host: string
  port: string
  user: string
  database: string
  filePath: string
  readOnly: boolean
  createIfMissing: boolean
  tag: Tag
  color: string
  safeMode: SafeMode
  aiAccess: AIAccess
  sshEnabled: boolean
  sshHost: string
  sshPort: string
  sshUser: string
  sshAuth: SSHAuthMethod
  sshKeyPath: string
  /** Jump hosts, in dialling order. */
  sshJumps: HopDraft[]
  sslMode: SSLMode
  sslCA: string
  sslCert: string
  sslKey: string
  cloudSqlEnabled: boolean
  cloudSqlInstance: string
  cloudSqlIpType: CloudSQLIPType
  cloudSqlIam: boolean
  cloudSqlCredentials: string
  options: OptionRow[]
}

/** One driver option row in the Advanced tab. */
export interface OptionRow {
  key: string
  value: string
}

type Errors = Partial<Record<keyof Draft, string>>

/** Draft fields that hold a file path (with a Browse… button). */
type PathKey = 'sshKeyPath' | 'sslCA' | 'sslCert' | 'sslKey' | 'cloudSqlCredentials'

type FormTab = 'general' | 'cloudsql' | 'ssh' | 'ssl' | 'advanced'

/** A secret field: what was typed and whether it was touched. */
interface SecretState {
  value: string
  touched: boolean
}

const untouched: SecretState = { value: '', touched: false }

type TestState = { status: 'idle' } | { status: 'running' } | { status: 'ok'; version: string } | { status: 'error'; message: string }

const FALLBACK_PORTS: Record<Kind, number> = { postgres: 5432, mysql: 3306, mariadb: 3306, sqlite: 0 }

function defaultPort(drivers: DriverInfo[], kind: Kind): number {
  return drivers.find((d) => d.kind === kind)?.defaultPort ?? FALLBACK_PORTS[kind]
}

function toDraft(c: Connection | undefined, drivers: DriverInfo[]): Draft {
  const kind = c?.kind ?? 'postgres'
  const port = c?.port || defaultPort(drivers, kind)
  return {
    name: c?.name ?? '',
    kind,
    host: c?.host ?? (c ? '' : 'localhost'),
    port: isFileBased(kind) ? '' : String(port),
    user: c?.user ?? '',
    database: c?.database ?? '',
    filePath: c?.filePath ?? '',
    readOnly: c?.readOnly ?? false,
    createIfMissing: c?.createIfMissing ?? false,
    tag: c?.tag ?? 'none',
    color: c?.color ?? '',
    safeMode: c?.safeMode ?? 'off',
    aiAccess: c?.aiAccess ?? 'off',
    sshEnabled: c?.ssh?.enabled ?? false,
    sshHost: c?.ssh?.host ?? '',
    sshPort: String(c?.ssh?.port || 22),
    sshUser: c?.ssh?.user ?? '',
    sshAuth: c?.ssh?.authMethod ?? 'password',
    sshKeyPath: c?.ssh?.keyPath ?? '',
    sshJumps: toHopDrafts(c?.ssh?.jumps),
    sslMode: c?.ssl?.mode ?? '',
    sslCA: c?.ssl?.caFile ?? '',
    sslCert: c?.ssl?.certFile ?? '',
    sslKey: c?.ssl?.keyFile ?? '',
    cloudSqlEnabled: c?.cloudSql?.enabled ?? false,
    cloudSqlInstance: c?.cloudSql?.instance ?? '',
    cloudSqlIpType: c?.cloudSql?.ipType || 'private',
    cloudSqlIam: c?.cloudSql?.iamAuth ?? false,
    cloudSqlCredentials: c?.cloudSql?.credentialsFile ?? '',
    options: Object.entries(c?.options ?? {}).flatMap(([key, value]) => (value === undefined ? [] : [{ key, value }])),
  }
}

/** Option keys that have their own field (the backend rejects them as options). */
const RESERVED_OPTIONS: Record<Kind, string[]> = {
  postgres: ['host', 'hostaddr', 'port', 'user', 'password', 'passfile', 'dbname', 'database'],
  mysql: ['user', 'passwd', 'password', 'net', 'addr', 'dbname'],
  mariadb: ['user', 'passwd', 'password', 'net', 'addr', 'dbname'],
  sqlite: [],
}

/** Error for the option rows, or undefined when they are valid. */
export function validateOptions(kind: Kind, rows: OptionRow[]): string | undefined {
  const seen = new Set<string>()
  for (const { key, value } of rows) {
    const k = key.trim()
    if (!k) {
      if (value.trim()) return 'Every option needs a name'
      continue
    }
    if (RESERVED_OPTIONS[kind].includes(k.toLowerCase())) return `"${k}" has its own field and cannot be an option`
    if (seen.has(k)) return `Option "${k}" is listed twice`
    seen.add(k)
  }
  return undefined
}

const validPort = (p: string) => /^\d+$/.test(p.trim()) && Number(p) >= 1 && Number(p) <= 65535

/** Validates a draft; returns field errors (empty when valid). */
export function validateDraft(d: Draft): Errors {
  const errors: Errors = {}
  if (!d.name.trim()) errors.name = 'Name is required'
  if (isFileBased(d.kind)) {
    if (!d.filePath.trim()) errors.filePath = 'Database file is required'
  } else {
    if (d.cloudSqlEnabled) {
      const instance = d.cloudSqlInstance.trim()
      if (!instance) errors.cloudSqlInstance = 'Instance connection name is required'
      else if (!validCloudSQLInstance(instance)) errors.cloudSqlInstance = 'Use the instance connection name: project:region:instance'
    } else {
      if (!d.host.trim()) errors.host = 'Host is required'
      const port = Number(d.port)
      if (!/^\d+$/.test(d.port.trim()) || port < 1 || port > 65535) errors.port = 'Port must be between 1 and 65535'
      // The connector encrypts Cloud SQL connections; SSL settings are not used.
      if (Boolean(d.sslCert.trim()) !== Boolean(d.sslKey.trim())) errors.sslKey = 'Give both the client certificate and its key'
    }
    if (d.sshEnabled) {
      if (!d.sshHost.trim()) errors.sshHost = 'SSH host is required'
      if (!validPort(d.sshPort)) errors.sshPort = 'Port must be between 1 and 65535'
      if (!d.sshUser.trim()) errors.sshUser = 'SSH user is required'
      if (d.sshAuth === 'key' && !d.sshKeyPath.trim()) errors.sshKeyPath = 'Private key file is required'
      if (Object.keys(validateHops(d.sshJumps)).length) errors.sshJumps = 'Check the jump hosts'
    }
    const optionsError = validateOptions(d.kind, d.options)
    if (optionsError) errors.options = optionsError
  }
  return errors
}

/** The tab that holds a field (to show the first error). */
function tabOf(field: keyof Draft): FormTab {
  if (field.startsWith('cloudSql')) return 'cloudsql'
  if (field.startsWith('ssh')) return 'ssh'
  if (field.startsWith('ssl')) return 'ssl'
  if (field === 'options') return 'advanced'
  return 'general'
}

/** JSON form of Go's zero time.Time; "" fails to unmarshal. */
export const GO_ZERO_TIME = '0001-01-01T00:00:00Z'

function toConnection(d: Draft, initial: Connection | undefined): Connection {
  const file = isFileBased(d.kind)
  return {
    // Keep fields the form does not edit (ssh, ssl, timestamps).
    // New connections use Go's zero time: the backend decodes these into
    // time.Time, which rejects "" (the Store sets the real values on save).
    ...(initial ?? { id: '', hasPassword: false, createdAt: GO_ZERO_TIME, updatedAt: GO_ZERO_TIME }),
    name: d.name.trim(),
    kind: d.kind,
    host: file ? '' : d.host.trim(),
    port: file ? 0 : Number(d.port),
    user: file ? '' : d.user.trim(),
    database: file ? '' : d.database.trim(),
    filePath: file ? d.filePath.trim() : '',
    readOnly: file && d.readOnly,
    createIfMissing: file && d.createIfMissing,
    tag: d.tag,
    color: d.color,
    safeMode: d.safeMode,
    aiAccess: d.aiAccess,
    ssh: file
      ? null
      : {
          enabled: d.sshEnabled,
          host: d.sshHost.trim(),
          port: validPort(d.sshPort) ? Number(d.sshPort) : 22,
          user: d.sshUser.trim(),
          authMethod: d.sshAuth,
          keyPath: d.sshKeyPath.trim(),
          // Only with jump hosts, so connections without keep their shape.
          ...(d.sshJumps.length ? { jumps: toHops(d.sshJumps) } : {}),
        },
    options: file ? initial?.options : toOptions(d.options),
    ssl: file ? null : { mode: d.sslMode, caFile: d.sslCA.trim(), certFile: d.sslCert.trim(), keyFile: d.sslKey.trim() },
    cloudSql: file
      ? null
      : {
          enabled: d.cloudSqlEnabled,
          instance: d.cloudSqlInstance.trim(),
          ipType: d.cloudSqlIpType,
          iamAuth: d.cloudSqlIam,
          credentialsFile: d.cloudSqlCredentials.trim(),
        },
  }
}

/** Option rows as the stored map; undefined when there are none. */
function toOptions(rows: OptionRow[]): Record<string, string> | undefined {
  const entries = rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value] as const)
  return entries.length ? Object.fromEntries(entries) : undefined
}

/**
 * Tag change: choosing Production suggests confirm safe mode (a UI default
 * only; the user can change it), unless a stricter mode is already set.
 */
export function safeModeForTag(tag: Tag, current: SafeMode): SafeMode {
  return tag === 'prod' && current === 'off' ? 'confirm' : current
}

const KEY_FILTERS: FileFilter[] = [{ displayName: 'All files', pattern: '*' }]
const JSON_FILTERS: FileFilter[] = [
  { displayName: 'Service account keys (*.json)', pattern: '*.json' },
  { displayName: 'All files', pattern: '*' },
]
const CERT_FILTERS: FileFilter[] = [
  { displayName: 'Certificates and keys (*.pem, *.crt, *.key)', pattern: '*.pem;*.crt;*.cer;*.key' },
  { displayName: 'All files', pattern: '*' },
]

export default function ConnectionForm({
  initial,
  drivers,
  platform,
  onSave,
  onTest,
  onConnect,
  onClose,
  onTrustHostKey,
  pickFile = dialogApi.openFile,
}: ConnectionFormProps) {
  const uid = useId()
  const [draft, setDraft] = useState<Draft>(() => toDraft(initial, drivers))
  const [password, setPassword] = useState('')
  const [passwordTouched, setPasswordTouched] = useState(false)
  const [errors, setErrors] = useState<Errors>({})
  const [hopErrors, setHopErrors] = useState<Record<number, HopErrors>>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [test, setTest] = useState<TestState>({ status: 'idle' })
  const [tab, setTab] = useState<FormTab>('general')
  const [sshPassword, setSshPassword] = useState<SecretState>(untouched)
  const [sshPassphrase, setSshPassphrase] = useState<SecretState>(untouched)
  const [hostKey, setHostKey] = useState<{ info: HostKeyInfo; busy: boolean } | null>(null)
  const [pickError, setPickError] = useState<string | null>(null)
  // The connection once saved (so a second Save updates instead of creating).
  const savedRef = useRef<Connection | undefined>(initial)
  const nameRef = useRef<HTMLInputElement>(null)
  const kinds: Kind[] = drivers.length ? drivers.map((d) => d.kind) : (Object.keys(KIND_LABELS) as Kind[])

  useEffect(() => {
    nameRef.current?.focus()
  }, [])

  const hasSavedPassword = Boolean(savedRef.current?.hasPassword)
  const file = isFileBased(draft.kind)
  const cloud = !file && draft.cloudSqlEnabled
  const iam = cloud && draft.cloudSqlIam
  const editing = Boolean(initial)

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }))
    setErrors((e) => ({ ...e, [key]: undefined }))
    setTest({ status: 'idle' })
  }

  function changeKind(kind: Kind) {
    setDraft((d) => {
      const modes = sslModes(kind).map((m) => m.value)
      return { ...d, kind, port: isFileBased(kind) ? '' : String(defaultPort(drivers, kind)), sslMode: modes.includes(d.sslMode) ? d.sslMode : '' }
    })
    setErrors({})
    setTest({ status: 'idle' })
    if (isFileBased(kind)) setTab('general')
  }

  /** null = keep the stored secret; '' = clear it. */
  function secrets(): Secrets {
    return {
      password: passwordTouched ? password : null,
      sshPassword: sshPassword.touched ? sshPassword.value : null,
      sshPassphrase: sshPassphrase.touched ? sshPassphrase.value : null,
      ...(draft.sshJumps.length && !file ? { jumps: hopSecrets(draft.sshJumps) } : {}),
    }
  }

  function changeJumps(hops: HopDraft[]) {
    update('sshJumps', hops)
    setHopErrors({})
  }

  function check(): Connection | null {
    const errs = validateDraft(draft)
    setErrors(errs)
    setHopErrors(errs.sshJumps ? validateHops(draft.sshJumps) : {})
    const first = Object.keys(errs)[0] as keyof Draft | undefined
    if (first) {
      setTab(tabOf(first))
      return null
    }
    return toConnection(draft, savedRef.current)
  }

  async function runTest() {
    const c = check()
    if (!c) return
    setTest({ status: 'running' })
    try {
      setTest({ status: 'ok', version: await onTest(c, secrets()) })
    } catch (err) {
      const info = hostKeyInfo(err)
      if (info) {
        setTest({ status: 'error', message: info.message })
        setHostKey({ info, busy: false })
        return
      }
      setTest({ status: 'error', message: errorMessage(err) })
    }
  }

  async function trustHostKey() {
    if (!hostKey || !onTrustHostKey) return
    setHostKey({ ...hostKey, busy: true })
    try {
      await onTrustHostKey(hostKey.info)
    } catch (err) {
      setHostKey(null)
      setTest({ status: 'error', message: errorMessage(err) })
      return
    }
    setHostKey(null)
    await runTest()
  }

  async function browseHopKey(i: number) {
    setPickError(null)
    try {
      const path = await pickFile(`Choose an SSH private key for jump host ${i + 1}`, KEY_FILTERS)
      if (path) changeJumps(draft.sshJumps.map((h, j) => (j === i ? { ...h, keyPath: path } : h)))
    } catch (err) {
      setPickError(errorMessage(err))
    }
  }

  async function browse(key: PathKey, title: string, filters: FileFilter[]) {
    setPickError(null)
    try {
      const path = await pickFile(title, filters)
      if (path) update(key, path)
    } catch (err) {
      setPickError(errorMessage(err))
    }
  }

  async function save(): Promise<Connection | null> {
    const c = check()
    if (!c) return null
    setBusy(true)
    setSubmitError(null)
    try {
      const saved = await onSave(c, secrets())
      savedRef.current = saved
      setPassword('')
      setPasswordTouched(false)
      setSshPassword(untouched)
      setSshPassphrase(untouched)
      setDraft((d) => ({ ...d, sshJumps: afterSave(d.sshJumps, saved.ssh?.jumps) }))
      return saved
    } catch (err) {
      setSubmitError(errorMessage(err))
      return null
    } finally {
      setBusy(false)
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (await save()) onClose()
  }

  async function handleConnect() {
    const saved = await save()
    if (saved) {
      onClose()
      await onConnect(saved)
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (matchesShortcut(e, platform, 'Enter')) {
      e.preventDefault()
      void handleConnect()
    }
  }

  const field = (name: keyof Draft) => `${uid}-${name}`
  const err = (name: keyof Draft) =>
    errors[name] ? (
      <span className="field-error" id={`${field(name)}-error`} role="alert">
        {errors[name]}
      </span>
    ) : null
  const aria = (name: keyof Draft) => ({
    id: field(name),
    'aria-invalid': errors[name] ? true : undefined,
    'aria-describedby': errors[name] ? `${field(name)}-error` : undefined,
  })
  const accent = connectionColor(draft)
  const tabErr = (t: FormTab) => (Object.keys(errors) as (keyof Draft)[]).some((k) => errors[k] && tabOf(k) === t)
  const secretField = (
    id: string,
    label: string,
    state: SecretState,
    setState: (s: SecretState) => void,
    saved: boolean,
  ) => (
    <>
      <label htmlFor={`${uid}-${id}`}>{label}</label>
      <div className="field password-field">
        <input
          id={`${uid}-${id}`}
          type="password"
          autoComplete="new-password"
          placeholder={saved && !state.touched ? '•••••••• saved' : ''}
          value={state.value}
          onChange={(e) => {
            setState({ value: e.target.value, touched: true })
            setTest({ status: 'idle' })
          }}
        />
        {saved && !(state.touched && state.value === '') && (
          <button type="button" className="link-button" aria-label={`Clear saved ${label.toLowerCase()}`} onClick={() => setState({ value: '', touched: true })}>
            Clear saved
          </button>
        )}
        {saved && state.touched && state.value === '' && <span className="hint">Saved {label.toLowerCase()} will be removed</span>}
      </div>
    </>
  )
  const pathField = (key: PathKey, label: string, title: string, filters: FileFilter[], placeholder: string, disabled = false) => (
    <>
      <label htmlFor={field(key)}>{label}</label>
      <div className="field">
        <div className="path-field">
          <input {...aria(key)} className="mono" placeholder={placeholder} value={draft[key]} disabled={disabled} onChange={(e) => update(key, e.target.value)} />
          <button type="button" disabled={disabled} onClick={() => void browse(key, title, filters)} aria-label={`Browse for ${label.toLowerCase()}`}>
            Browse…
          </button>
        </div>
        {err(key)}
      </div>
    </>
  )

  return (
    <div className="dialog-backdrop">
      <form
        className="dialog connection-form"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        onSubmit={handleSubmit}
        onKeyDown={handleKeyDown}
        noValidate
        style={accent ? { borderTopColor: accent } : undefined}
      >
        <h2 id={`${uid}-title`}>{editing ? 'Edit connection' : 'New connection'}</h2>

        {!file && (
          <div className="form-tabs" role="tablist" aria-label="Connection settings">
            {(
              [
                ['general', 'General'],
                ['cloudsql', 'Cloud SQL'],
                ['ssh', 'SSH'],
                ['ssl', 'SSL'],
                ['advanced', 'Advanced'],
              ] as [FormTab, string][]
            ).map(([t, label]) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                className={`${tab === t ? 'active' : ''}${tabErr(t) ? ' has-error' : ''}`}
                onClick={() => setTab(t)}
              >
                {label}
                {t === 'cloudsql' && draft.cloudSqlEnabled && <span className="tab-dot" aria-label="enabled" />}
                {t === 'ssh' && draft.sshEnabled && <span className="tab-dot" aria-label="enabled" />}
                {t === 'advanced' && draft.options.length > 0 && <span className="tab-dot" aria-label="in use" />}
                {t === 'ssl' && !cloud && draft.sslMode && draft.sslMode !== 'disable' && <span className="tab-dot" aria-label="enabled" />}
              </button>
            ))}
          </div>
        )}

        {tab === 'ssh' && !file && (
          <div className="form-grid" role="tabpanel" aria-label="SSH">
            <span />
            <label className="checks">
              <input type="checkbox" checked={draft.sshEnabled} onChange={(e) => update('sshEnabled', e.target.checked)} /> Connect through an SSH
              tunnel
            </label>

            <label htmlFor={field('sshHost')}>SSH host</label>
            <div className="field host-port">
              <div className="field">
                <input {...aria('sshHost')} placeholder="bastion.example.com" value={draft.sshHost} disabled={!draft.sshEnabled} onChange={(e) => update('sshHost', e.target.value)} />
                {err('sshHost')}
              </div>
              <label htmlFor={field('sshPort')} className="inline-label">
                SSH port
              </label>
              <div className="field port">
                <input {...aria('sshPort')} inputMode="numeric" value={draft.sshPort} disabled={!draft.sshEnabled} onChange={(e) => update('sshPort', e.target.value)} />
                {err('sshPort')}
              </div>
            </div>

            <label htmlFor={field('sshUser')}>SSH user</label>
            <div className="field">
              <input {...aria('sshUser')} autoComplete="off" value={draft.sshUser} disabled={!draft.sshEnabled} onChange={(e) => update('sshUser', e.target.value)} />
              {err('sshUser')}
            </div>

            <label htmlFor={field('sshAuth')}>Authentication</label>
            <select id={field('sshAuth')} value={draft.sshAuth} disabled={!draft.sshEnabled} onChange={(e) => update('sshAuth', e.target.value as SSHAuthMethod)}>
              <option value="password">Password</option>
              <option value="key">Private key</option>
              <option value="agent">SSH agent</option>
            </select>

            {draft.sshAuth === 'password' && secretField('ssh-password', 'SSH password', sshPassword, setSshPassword, Boolean(savedRef.current?.hasSshPassword))}
            {draft.sshAuth === 'key' && (
              <>
                {pathField('sshKeyPath', 'Private key', 'Choose an SSH private key', KEY_FILTERS, '~/.ssh/id_ed25519')}
                {secretField('ssh-passphrase', 'Passphrase', sshPassphrase, setSshPassphrase, Boolean(savedRef.current?.hasSshPassphrase))}
              </>
            )}
            {draft.sshAuth === 'agent' && (
              <>
                <span />
                <span className="hint">Uses the running SSH agent ({platform === 'windows' ? 'OpenSSH agent service' : '$SSH_AUTH_SOCK'}).</span>
              </>
            )}
            <span />
            <span className="hint">
              {cloud
                ? 'The Cloud SQL connector reaches the instance from the SSH server, on port 3307 of its IP (allow it in the VPC firewall). Google sign-in still goes from this computer.'
                : 'The database host and port are reached from the SSH server.'}{' '}
              Unknown host keys are shown for you to confirm, on every hop.
            </span>

            <span>Jump hosts</span>
            <div className="field">
              <JumpHosts hops={draft.sshJumps} errors={hopErrors} disabled={!draft.sshEnabled} onChange={changeJumps} onBrowseKey={(i) => void browseHopKey(i)} />
              {err('sshJumps')}
            </div>
          </div>
        )}

        {tab === 'cloudsql' && !file && (
          <div className="form-grid" role="tabpanel" aria-label="Cloud SQL">
            <span />
            <label className="checks">
              <input type="checkbox" checked={draft.cloudSqlEnabled} onChange={(e) => update('cloudSqlEnabled', e.target.checked)} /> Connect to a Google
              Cloud SQL instance
            </label>

            <label htmlFor={field('cloudSqlInstance')}>Instance</label>
            <div className="field">
              <input
                {...aria('cloudSqlInstance')}
                className="mono"
                autoComplete="off"
                placeholder="project:region:instance"
                value={draft.cloudSqlInstance}
                disabled={!draft.cloudSqlEnabled}
                onChange={(e) => update('cloudSqlInstance', e.target.value)}
              />
              {err('cloudSqlInstance')}
              <span className="hint">The instance connection name, from the instance&apos;s Overview page in the Google Cloud console.</span>
            </div>

            <label htmlFor={field('cloudSqlIpType')}>IP address</label>
            <select
              id={field('cloudSqlIpType')}
              value={draft.cloudSqlIpType}
              disabled={!draft.cloudSqlEnabled}
              onChange={(e) => update('cloudSqlIpType', e.target.value as CloudSQLIPType)}
            >
              {CLOUD_SQL_IP_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>

            {pathField(
              'cloudSqlCredentials',
              'Credentials file',
              'Choose a service account key file',
              JSON_FILTERS,
              'Application Default Credentials',
              !draft.cloudSqlEnabled,
            )}

            <span />
            <label className="checks">
              <input type="checkbox" checked={draft.cloudSqlIam} disabled={!draft.cloudSqlEnabled} onChange={(e) => update('cloudSqlIam', e.target.checked)} />{' '}
              Log in with IAM (no database password)
            </label>

            <span />
            <span className="hint">
              Without a key file, Lontar uses your Google sign-in from <code>gcloud auth application-default login</code>. Certificates and encryption
              are handled for you; the host, port and SSL settings are not used. A private IP must be reachable from this computer (VPN) or through the
              SSH tab&apos;s tunnel.
              {draft.cloudSqlIam && ' With IAM login, the user is the IAM principal (for a service account, its email without .gserviceaccount.com).'}
            </span>
          </div>
        )}

        {tab === 'ssl' && !file && (
          <div className="form-grid" role="tabpanel" aria-label="SSL">
            {cloud && (
              <>
                <span />
                <span className="hint">Not used: the Cloud SQL connector encrypts the connection.</span>
              </>
            )}
            <label htmlFor={field('sslMode')}>SSL mode</label>
            <div className="field">
              <select id={field('sslMode')} value={draft.sslMode} disabled={cloud} onChange={(e) => update('sslMode', e.target.value as SSLMode)}>
                {sslModes(draft.kind).map((m) => (
                  <option key={m.value || 'default'} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
              <span className="hint">
                {draft.sslMode === ''
                  ? `Uses the ${draft.kind === 'postgres' ? 'sslmode' : 'tls'} driver option if set (otherwise the driver default).`
                  : 'Overrides any sslmode / tls driver option.'}
              </span>
            </div>
            {pathField('sslCA', 'CA certificate', 'Choose the CA certificate', CERT_FILTERS, '/path/to/ca.pem', cloud)}
            {pathField('sslCert', 'Client certificate', 'Choose the client certificate', CERT_FILTERS, 'optional', cloud)}
            {pathField('sslKey', 'Client key', 'Choose the client key', CERT_FILTERS, 'optional', cloud)}
          </div>
        )}
        {tab === 'advanced' && !file && (
          <div className="form-grid" role="tabpanel" aria-label="Advanced">
            <span />
            <span className="hint">
              Driver options passed to the database driver, for example <code>allowCleartextPasswords</code> = <code>true</code> (MySQL) or{' '}
              <code>application_name</code> (PostgreSQL). Options that need an unencrypted password should only be used with TLS or an SSH tunnel.
            </span>
            {draft.options.map((row, i) => (
              <div key={i} className="option-row">
                <input
                  aria-label={`Option ${i + 1} name`}
                  className="mono"
                  placeholder="name"
                  autoComplete="off"
                  value={row.key}
                  onChange={(e) => update('options', draft.options.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)))}
                />
                <input
                  aria-label={`Option ${i + 1} value`}
                  className="mono"
                  placeholder="value"
                  autoComplete="off"
                  value={row.value}
                  onChange={(e) => update('options', draft.options.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))}
                />
                <button type="button" aria-label={`Remove option ${i + 1}`} onClick={() => update('options', draft.options.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
            ))}
            <span />
            <div className="field">
              <div>
                <button type="button" onClick={() => update('options', [...draft.options, { key: '', value: '' }])}>
                  Add option
                </button>
              </div>
              {err('options')}
            </div>
          </div>
        )}
        {pickError && (
          <p className="hint" role="status">
            {pickError}
          </p>
        )}

        <div className="form-grid" hidden={tab !== 'general'}>
          <label htmlFor={field('kind')}>Type</label>
          <div className="kind-field">
            <EngineBadge kind={draft.kind} className="kind-field-badge" />
            <select id={field('kind')} value={draft.kind} onChange={(e) => changeKind(e.target.value as Kind)}>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {drivers.find((d) => d.kind === k)?.displayName ?? KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <label htmlFor={field('name')}>Name</label>
          <div className="field">
            <input ref={nameRef} {...aria('name')} value={draft.name} onChange={(e) => update('name', e.target.value)} />
            {err('name')}
          </div>

          {file ? (
            <>
              <label htmlFor={field('filePath')}>Database file</label>
              <div className="field">
                <input
                  {...aria('filePath')}
                  className="mono"
                  placeholder="/path/to/database.sqlite"
                  value={draft.filePath}
                  onChange={(e) => update('filePath', e.target.value)}
                />
                {err('filePath')}
              </div>

              <span />
              <div className="checks">
                <label>
                  <input type="checkbox" checked={draft.readOnly} onChange={(e) => update('readOnly', e.target.checked)} /> Read-only
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.createIfMissing}
                    disabled={draft.readOnly}
                    onChange={(e) => update('createIfMissing', e.target.checked)}
                  />{' '}
                  Create file if missing
                </label>
              </div>
            </>
          ) : (
            <>
              <label htmlFor={field('host')}>Host</label>
              <div className="field host-port">
                <div className="field">
                  <input
                    {...aria('host')}
                    value={cloud ? '' : draft.host}
                    placeholder={cloud ? `Cloud SQL: ${draft.cloudSqlInstance.trim() || 'set on the Cloud SQL tab'}` : undefined}
                    disabled={cloud}
                    onChange={(e) => update('host', e.target.value)}
                  />
                  {err('host')}
                </div>
                <label htmlFor={field('port')} className="inline-label">
                  Port
                </label>
                <div className="field port">
                  <input
                    {...aria('port')}
                    inputMode="numeric"
                    value={cloud ? '' : draft.port}
                    disabled={cloud}
                    onChange={(e) => update('port', e.target.value)}
                  />
                  {err('port')}
                </div>
              </div>

              <label htmlFor={field('user')}>User</label>
              <input id={field('user')} autoComplete="off" value={draft.user} onChange={(e) => update('user', e.target.value)} />

              <label htmlFor={`${uid}-password`}>Password</label>
              <div className="field password-field">
                <input
                  id={`${uid}-password`}
                  type="password"
                  autoComplete="new-password"
                  placeholder={iam ? 'Not used with IAM login' : hasSavedPassword && !passwordTouched ? '•••••••• saved' : ''}
                  disabled={iam}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value)
                    setPasswordTouched(true)
                    setTest({ status: 'idle' })
                  }}
                />
                {hasSavedPassword && !(passwordTouched && password === '') && (
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      setPassword('')
                      setPasswordTouched(true)
                    }}
                  >
                    Clear saved
                  </button>
                )}
                {hasSavedPassword && passwordTouched && password === '' && (
                  <span className="hint">Saved password will be removed</span>
                )}
              </div>

              <label htmlFor={field('database')}>Database</label>
              <input id={field('database')} value={draft.database} onChange={(e) => update('database', e.target.value)} />
            </>
          )}

          <label htmlFor={field('tag')}>Tag</label>
          <select
            id={field('tag')}
            value={draft.tag}
            onChange={(e) => {
              const tag = e.target.value as Tag
              update('tag', tag)
              update('safeMode', safeModeForTag(tag, draft.safeMode))
            }}
          >
            {TAGS.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>

          <label htmlFor={field('safeMode')}>Safe mode</label>
          <div className="field">
            <select id={field('safeMode')} value={draft.safeMode} onChange={(e) => update('safeMode', e.target.value as SafeMode)}>
              {SAFE_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <span className="hint">{SAFE_MODES.find((m) => m.value === draft.safeMode)?.hint}</span>
          </div>

          <label htmlFor={field('aiAccess')}>AI access (MCP)</label>
          <div className="field">
            <select id={field('aiAccess')} value={draft.aiAccess} onChange={(e) => update('aiAccess', e.target.value as AIAccess)}>
              {AI_ACCESS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
            <span className="hint">
              {AI_ACCESS.find((a) => a.value === draft.aiAccess)?.hint}
              {draft.aiAccess === 'write' &&
                effectiveAIAccess({ aiAccess: draft.aiAccess, safeMode: draft.safeMode, kind: draft.kind, readOnly: draft.readOnly }) === 'read' &&
                ' This connection is read-only, so Claude gets read access only.'}
            </span>
          </div>

          <span id={`${uid}-color-label`}>Colour</span>
          <div className="swatches" role="radiogroup" aria-labelledby={`${uid}-color-label`}>
            <button
              type="button"
              role="radio"
              aria-checked={draft.color === ''}
              aria-label="Tag colour"
              className="swatch swatch-auto"
              onClick={() => update('color', '')}
            />
            {[...TAGS.filter((t) => t.color).map((t) => t.color), ...EXTRA_COLORS].map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={draft.color === c}
                aria-label={c}
                className="swatch"
                style={{ background: c }}
                onClick={() => update('color', c)}
              />
            ))}
          </div>
        </div>

        <div className="test-result" aria-live="polite">
          {test.status === 'running' && <span className="muted">Testing…</span>}
          {test.status === 'ok' && <span className="ok">Connection OK · {test.version}</span>}
          {test.status === 'error' && <span className="error">{test.message}</span>}
        </div>
        {submitError && (
          <p className="error" role="alert">
            {submitError}
          </p>
        )}

        <div className="dialog-actions">
          <button type="button" onClick={runTest} disabled={busy || test.status === 'running'}>
            Test
          </button>
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy}>
            Save
          </button>
          <button
            type="button"
            className="primary"
            onClick={handleConnect}
            disabled={busy}
            title={shortcutLabel(platform, 'Enter')}
          >
            Connect
          </button>
        </div>
      </form>
      {hostKey && <HostKeyDialog info={hostKey.info} busy={hostKey.busy} onAccept={() => void trustHostKey()} onCancel={() => setHostKey(null)} />}
    </div>
  )
}
