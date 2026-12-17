import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DRIVERS, makeConnection } from '../../test/mockBindings'
import ConnectionForm, { ConnectionFormProps, GO_ZERO_TIME, safeModeForTag, validateDraft } from './ConnectionForm'
import { NO_SECRETS, type Connection } from './types'

function setup(over: Partial<ConnectionFormProps> = {}) {
  const props: ConnectionFormProps = {
    drivers: DRIVERS,
    platform: 'linux',
    onSave: vi.fn(async (c: Connection) => ({ ...c, id: c.id || 'new-id' })),
    onTest: vi.fn(async () => 'PostgreSQL 16.4'),
    onConnect: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
  const user = userEvent.setup()
  render(<ConnectionForm {...props} />)
  return { props, user }
}

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement

describe('ConnectionForm', () => {
  afterEach(cleanup)

  it('creates a server connection with defaults', async () => {
    const { props, user } = setup()
    expect(screen.getByRole('heading', { name: 'New connection' })).toBeInTheDocument()
    expect(field('Name')).toHaveFocus()
    expect(field('Port').value).toBe('5432')
    expect(field('Host').value).toBe('localhost')

    await user.type(field('Name'), 'Local PG')
    await user.type(field('User'), 'me')
    await user.type(field('Database'), 'app')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: '', name: 'Local PG', kind: 'postgres', host: 'localhost', port: 5432, user: 'me', database: 'app', tag: 'none', color: '' }),
      NO_SECRETS,
    )
    expect(props.onClose).toHaveBeenCalled()
  })

  it('sends parseable zero timestamps for a new connection on Save and Test', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'New')
    await user.type(field('User'), 'me')
    await user.click(screen.getByRole('button', { name: 'Test' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    const zero = expect.objectContaining({ createdAt: GO_ZERO_TIME, updatedAt: GO_ZERO_TIME })
    expect(props.onTest).toHaveBeenCalledWith(zero, NO_SECRETS)
    expect(props.onSave).toHaveBeenCalledWith(zero, NO_SECRETS)
    // Must be a valid RFC 3339 timestamp (Go's time.Time rejects "").
    expect(Number.isNaN(Date.parse(GO_ZERO_TIME))).toBe(false)
  })

  it('keeps existing timestamps when editing', async () => {
    const initial = makeConnection()
    const { props, user } = setup({ initial })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ createdAt: initial.createdAt, updatedAt: initial.updatedAt }),
      NO_SECRETS,
    )
  })

  it('switches fields and default port with the driver', async () => {
    const { user } = setup()
    await user.selectOptions(field('Type'), 'mysql')
    expect(field('Port').value).toBe('3306')
    await user.selectOptions(field('Type'), 'sqlite')
    expect(screen.queryByLabelText('Host')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    expect(field('Database file')).toBeInTheDocument()
    expect(field('Read-only')).toBeInTheDocument()
    await user.selectOptions(field('Type'), 'postgres')
    expect(field('Port').value).toBe('5432')
  })

  it('saves SQLite connections with read-only and create options', async () => {
    const { props, user } = setup()
    await user.selectOptions(field('Type'), 'sqlite')
    await user.type(field('Name'), 'File')
    await user.type(field('Database file'), '/tmp/x.db')
    await user.click(field('Create file if missing'))
    await user.click(field('Read-only'))
    expect(field('Create file if missing')).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'sqlite', filePath: '/tmp/x.db', readOnly: true, createIfMissing: true, host: '', port: 0 }),
      NO_SECRETS,
    )
  })

  it('validates required fields and port range', async () => {
    const { props, user } = setup()
    await user.clear(field('Host'))
    await user.clear(field('Port'))
    await user.type(field('Port'), '70000')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByText('Name is required')).toBeInTheDocument()
    expect(screen.getByText('Host is required')).toBeInTheDocument()
    expect(screen.getByText('Port must be between 1 and 65535')).toBeInTheDocument()
    expect(field('Name')).toHaveAttribute('aria-invalid', 'true')
    expect(props.onSave).not.toHaveBeenCalled()

    // Editing a field clears its error.
    await user.type(field('Name'), 'x')
    expect(screen.queryByText('Name is required')).not.toBeInTheDocument()

    // Test is validated too.
    await user.click(screen.getByRole('button', { name: 'Test' }))
    expect(props.onTest).not.toHaveBeenCalled()
  })

  it('validateDraft covers SQLite and port edge cases', () => {
    const base = { name: 'n', kind: 'postgres' as const, host: 'h', port: '1', user: '', database: '', filePath: '', readOnly: false, createIfMissing: false, tag: 'none' as const, color: '', safeMode: 'off' as const, aiAccess: 'off' as const,
      sshEnabled: false, sshHost: '', sshPort: '22', sshUser: '', sshAuth: 'password' as const, sshKeyPath: '', sshJumps: [], sslMode: '' as const, sslCA: '', sslCert: '', sslKey: '',
      cloudSqlEnabled: false, cloudSqlInstance: '', cloudSqlIpType: 'private' as const, cloudSqlIam: false, cloudSqlCredentials: '', options: [] }
    expect(validateDraft(base)).toEqual({})
    expect(validateDraft({ ...base, port: '65535' })).toEqual({})
    expect(validateDraft({ ...base, port: '0' }).port).toBeDefined()
    expect(validateDraft({ ...base, port: '12a' }).port).toBeDefined()
    expect(validateDraft({ ...base, kind: 'sqlite' }).filePath).toBe('Database file is required')
    expect(validateDraft({ ...base, kind: 'sqlite', filePath: 'a.db', port: '' })).toEqual({})
  })

  it('sends a nil password when unchanged and shows the saved placeholder', async () => {
    const initial = makeConnection({ hasPassword: true, color: '#a371f7', options: { sslmode: 'require' } })
    const { props, user } = setup({ initial })
    expect(screen.getByRole('heading', { name: 'Edit connection' })).toBeInTheDocument()
    expect(field('Password')).toHaveAttribute('placeholder', '•••••••• saved')
    expect(field('Password').value).toBe('')
    expect(screen.getByRole('radio', { name: '#a371f7' })).toHaveAttribute('aria-checked', 'true')

    await user.clear(field('Name'))
    await user.type(field('Name'), 'Renamed')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1', name: 'Renamed', options: { sslmode: 'require' } }),
      NO_SECRETS,
    )
  })

  it('sends a changed password', async () => {
    const { props, user } = setup({ initial: makeConnection() })
    await user.type(field('Password'), `p@ss:w/rd'"%`)
    expect(field('Password')).toHaveAttribute('placeholder', '')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.anything(), { ...NO_SECRETS, password: `p@ss:w/rd'"%` })
  })

  it('clears a saved password with an empty string', async () => {
    const { props, user } = setup({ initial: makeConnection() })
    await user.click(screen.getByRole('button', { name: 'Clear saved' }))
    expect(screen.getByText('Saved password will be removed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear saved' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.anything(), { ...NO_SECRETS, password: '' })
  })

  it('has no saved placeholder without a stored password', () => {
    setup({ initial: makeConnection({ hasPassword: false }) })
    expect(field('Password')).toHaveAttribute('placeholder', '')
    expect(screen.queryByRole('button', { name: 'Clear saved' })).not.toBeInTheDocument()
  })

  it('shows a successful test with the server version', async () => {
    let resolve!: (v: string) => void
    const onTest = vi.fn(() => new Promise<string>((r) => (resolve = r)))
    const { user } = setup({ initial: makeConnection(), onTest })
    await user.click(screen.getByRole('button', { name: 'Test' }))
    expect(screen.getByText('Testing…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Test' })).toBeDisabled()
    expect(onTest).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), NO_SECRETS)
    resolve('PostgreSQL 16.4')
    expect(await screen.findByText('Connection OK · PostgreSQL 16.4')).toBeInTheDocument()

    // Changing a field resets the result.
    await user.type(field('Database'), 'x')
    expect(screen.queryByText(/Connection OK/)).not.toBeInTheDocument()
  })

  it('shows a failed test', async () => {
    const onTest = vi.fn(async () => {
      throw new Error('password authentication failed for user "app"')
    })
    const { user } = setup({ onTest })
    await user.type(field('Name'), 'x')
    await user.type(field('Password'), 'typed')
    await user.click(screen.getByRole('button', { name: 'Test' }))
    expect(await screen.findByText('password authentication failed for user "app"')).toBeInTheDocument()
    expect(onTest).toHaveBeenCalledWith(expect.anything(), { ...NO_SECRETS, password: 'typed' })
  })

  it('shows save errors and stays open', async () => {
    const onSave = vi.fn(async () => {
      throw new Error('keychain: no secret service')
    })
    const { props, user } = setup({ onSave })
    await user.type(field('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('keychain: no secret service')
    expect(props.onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Connect' }))
    expect(props.onConnect).not.toHaveBeenCalled()
  })

  it('saves then connects', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-id' })))
    expect(props.onClose).toHaveBeenCalled()
  })

  it('supports Escape, Mod+Enter, tag and colour selection', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'x')
    await user.selectOptions(field('Tag'), 'staging')
    await user.click(screen.getByRole('radio', { name: '#39c5cf' }))
    await user.click(screen.getByRole('radio', { name: 'Tag colour' }))
    await user.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() => expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ tag: 'staging', color: '' })))

    cleanup()
    const second = setup()
    await second.user.keyboard('{Escape}')
    expect(second.props.onClose).toHaveBeenCalled()
  })

  it('falls back to built-in kinds without driver info', async () => {
    const { user } = setup({ drivers: [] })
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(expect.arrayContaining(['PostgreSQL', 'MySQL', 'MariaDB', 'SQLite']))
    await user.selectOptions(field('Type'), 'mariadb')
    expect(field('Port').value).toBe('3306')
  })

  it('opens an existing SQLite connection', () => {
    setup({ initial: makeConnection({ kind: 'sqlite', host: undefined, port: undefined, filePath: '/data/a.db', readOnly: true }) })
    expect(field('Database file').value).toBe('/data/a.db')
    expect(field('Read-only')).toBeChecked()
  })

  it('chooses a safe mode; Production suggests confirm', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'Prod')
    expect(field('Safe mode').value).toBe('off')
    await user.selectOptions(field('Tag'), 'prod')
    expect(field('Safe mode').value).toBe('confirm')
    expect(screen.getByText('Ask before running writes and before committing edits')).toBeInTheDocument()
    // The user can still change it.
    await user.selectOptions(field('Safe mode'), 'readonly')
    await user.selectOptions(field('Tag'), 'dev')
    expect(field('Safe mode').value).toBe('readonly')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ tag: 'dev', safeMode: 'readonly' }), NO_SECRETS)
  })

  it('sets AI access, off by default, and notes when read-only caps it', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'Shop')
    expect(field('AI access (MCP)').value).toBe('off')
    expect(screen.getByText('Not visible to AI assistants')).toBeInTheDocument()
    await user.selectOptions(field('AI access (MCP)'), 'write')
    expect(screen.getByText(/each change approved by you first/)).toBeInTheDocument()
    expect(screen.queryByText(/gets read access only/)).not.toBeInTheDocument()
    await user.selectOptions(field('Safe mode'), 'readonly')
    expect(screen.getByText(/gets read access only/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ aiAccess: 'write', safeMode: 'readonly' }), NO_SECRETS)
  })

  it('keeps a saved AI access when editing', async () => {
    const { props, user } = setup({ initial: makeConnection({ aiAccess: 'read' }) })
    expect(field('AI access (MCP)').value).toBe('read')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ aiAccess: 'read' }), NO_SECRETS)
  })

  it('keeps a saved safe mode when editing', async () => {
    const { props, user } = setup({ initial: makeConnection({ tag: 'prod', safeMode: 'off' }) })
    expect(field('Safe mode').value).toBe('off')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ safeMode: 'off' }), NO_SECRETS)
    expect(safeModeForTag('prod', 'off')).toBe('confirm')
    expect(safeModeForTag('prod', 'readonly')).toBe('readonly')
    expect(safeModeForTag('dev', 'off')).toBe('off')
  })
})

describe('ConnectionForm advanced options', () => {
  afterEach(cleanup)

  it('adds, saves and removes driver options', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'MySQL')
    await user.click(screen.getByRole('tab', { name: /^Advanced/ }))
    await user.click(screen.getByRole('button', { name: 'Add option' }))
    await user.type(screen.getByLabelText('Option 1 name'), 'allowCleartextPasswords')
    await user.type(screen.getByLabelText('Option 1 value'), 'true')
    await user.click(screen.getByRole('button', { name: 'Add option' }))
    await user.click(screen.getByRole('button', { name: 'Remove option 2' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ options: { allowCleartextPasswords: 'true' } }),
      expect.anything(),
    )
  })

  it('loads existing options and drops them when removed', async () => {
    const { props, user } = setup({ initial: makeConnection({ options: { charset: 'utf8mb4', skip: undefined } }) })
    await user.click(screen.getByRole('tab', { name: /^Advanced/ }))
    expect(screen.getByLabelText('Option 1 name')).toHaveValue('charset')
    expect(screen.queryByLabelText('Option 2 name')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Remove option 1' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ options: undefined }), expect.anything())
  })

  it('shows an error on the Advanced tab for invalid options', async () => {
    const { props, user } = setup({ initial: makeConnection({ options: { host: 'x' } }) })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('"host" has its own field')
    expect(props.onSave).not.toHaveBeenCalled()
  })
})

describe('validateOptions', () => {
  it('checks names, reserved keys and duplicates', async () => {
    const { validateOptions } = await import('./ConnectionForm')
    expect(validateOptions('mysql', [])).toBeUndefined()
    expect(validateOptions('mysql', [{ key: '', value: '' }])).toBeUndefined()
    expect(validateOptions('mysql', [{ key: '', value: 'v' }])).toMatch(/needs a name/)
    expect(validateOptions('mysql', [{ key: 'Passwd', value: '1' }])).toMatch(/own field/)
    expect(validateOptions('postgres', [{ key: 'passwd', value: '1' }])).toBeUndefined()
    expect(validateOptions('mysql', [{ key: 'a', value: '1' }, { key: 'a', value: '2' }])).toMatch(/twice/)
  })
})
