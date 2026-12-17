import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DRIVERS, makeConnection } from '../../test/mockBindings'
import ConnectionForm, { validateDraft, type ConnectionFormProps } from './ConnectionForm'
import { NO_SECRETS, type Connection } from './types'

function setup(over: Partial<ConnectionFormProps> = {}) {
  const props: ConnectionFormProps = {
    drivers: DRIVERS,
    platform: 'linux',
    onSave: vi.fn(async (c: Connection) => ({ ...c, id: c.id || 'new-id' })),
    onTest: vi.fn(async () => 'PostgreSQL 16.4'),
    onConnect: vi.fn(),
    onClose: vi.fn(),
    pickFile: vi.fn(async () => '/home/me/keys/lontar-sa.json'),
    ...over,
  }
  const user = userEvent.setup()
  render(<ConnectionForm {...props} />)
  return { props, user }
}

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement
const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}`) })

describe('ConnectionForm Cloud SQL', () => {
  afterEach(cleanup)

  it('configures a Cloud SQL instance instead of host and port', async () => {
    const { props, user } = setup()
    await user.type(field('Name'), 'Office GCP')
    await user.type(field('User'), 'app')
    await user.click(tab('Cloud SQL'))
    expect(field('Instance')).toBeDisabled()
    expect(field('IP address')).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /Cloud SQL instance/ }))
    expect(tab('Cloud SQL').querySelector('.tab-dot')).not.toBeNull()

    // The instance is required and checked; the error opens the tab.
    await user.click(tab('General'))
    expect(field('Host')).toBeDisabled()
    expect(field('Host')).toHaveAttribute('placeholder', 'Cloud SQL: set on the Cloud SQL tab')
    expect(field('Port')).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).not.toHaveBeenCalled()
    expect(tab('Cloud SQL')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Instance connection name is required')).toBeInTheDocument()

    await user.type(field('Instance'), '10.20.0.3')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByText('Use the instance connection name: project:region:instance')).toBeInTheDocument()

    await user.clear(field('Instance'))
    await user.type(field('Instance'), 'acme-prod:asia-southeast2:main-db')
    expect(field('IP address').value).toBe('private')
    await user.click(screen.getByRole('button', { name: 'Browse for credentials file' }))
    expect(props.pickFile).toHaveBeenCalledWith('Choose a service account key file', expect.any(Array))
    expect(field('Credentials file').value).toBe('/home/me/keys/lontar-sa.json')

    await user.click(tab('General'))
    expect(field('Host')).toHaveAttribute('placeholder', 'Cloud SQL: acme-prod:asia-southeast2:main-db')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudSql: {
          enabled: true,
          instance: 'acme-prod:asia-southeast2:main-db',
          ipType: 'private',
          iamAuth: false,
          credentialsFile: '/home/me/keys/lontar-sa.json',
        },
      }),
      NO_SECRETS,
    )
  })

  it('logs in with IAM: the password is not used', async () => {
    const initial = makeConnection({ hasPassword: true, cloudSql: { enabled: true, instance: 'p:r:i', ipType: 'public' } })
    const { props, user } = setup({ initial })
    expect(field('Password')).not.toBeDisabled()
    await user.click(tab('Cloud SQL'))
    expect(field('IP address').value).toBe('public')
    await user.click(screen.getByRole('checkbox', { name: /Log in with IAM/ }))
    expect(screen.getByText(/the user is the IAM principal/)).toBeInTheDocument()
    await user.selectOptions(field('IP address'), 'psc')
    await user.click(tab('General'))
    expect(field('Password')).toBeDisabled()
    expect(field('Password')).toHaveAttribute('placeholder', 'Not used with IAM login')
    await user.click(screen.getByRole('button', { name: 'Test' }))
    expect(props.onTest).toHaveBeenCalledWith(
      expect.objectContaining({ cloudSql: expect.objectContaining({ ipType: 'psc', iamAuth: true }) }),
      NO_SECRETS,
    )
  })

  it('disables the SSL settings and explains the SSH route', async () => {
    const initial = makeConnection({
      ssl: { mode: 'verify-full', caFile: '/ca.pem' },
      ssh: { enabled: true, host: 'bastion', port: 22, user: 'me', authMethod: 'agent' },
      cloudSql: { enabled: true, instance: 'p:r:i' },
    })
    const { user } = setup({ initial })
    // No "enabled" dot on SSL: it is not used.
    expect(tab('SSL').querySelector('.tab-dot')).toBeNull()
    await user.click(tab('SSL'))
    expect(screen.getByText('Not used: the Cloud SQL connector encrypts the connection.')).toBeInTheDocument()
    expect(field('SSL mode')).toBeDisabled()
    expect(field('CA certificate')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Browse for ca certificate' })).toBeDisabled()
    await user.click(tab('SSH'))
    expect(screen.getByText(/on port 3307 of its IP/)).toBeInTheDocument()
  })

  it('keeps the SSL tab and host checks when Cloud SQL is off', async () => {
    const initial = makeConnection({ ssl: { mode: 'require' }, cloudSql: { enabled: false, instance: 'p:r:i' } })
    const { props, user } = setup({ initial })
    expect(tab('SSL').querySelector('.tab-dot')).not.toBeNull()
    expect(field('Host')).not.toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'db.example.com', cloudSql: expect.objectContaining({ enabled: false, instance: 'p:r:i', ipType: 'private' }) }),
      NO_SECRETS,
    )
  })

  it('drops Cloud SQL for SQLite', async () => {
    const { props, user } = setup()
    await user.selectOptions(field('Type'), 'sqlite')
    expect(screen.queryByRole('tab', { name: /Cloud SQL/ })).not.toBeInTheDocument()
    await user.type(field('Name'), 'File')
    await user.type(field('Database file'), '/tmp/x.db')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ cloudSql: null }), NO_SECRETS)
  })

  it('validateDraft checks SSH but not host, port or SSL with Cloud SQL', () => {
    const base = {
      name: 'n', kind: 'postgres' as const, host: '', port: '', user: '', database: '', filePath: '', readOnly: false, createIfMissing: false,
      tag: 'none' as const, color: '', safeMode: 'off' as const, aiAccess: 'off' as const, sshEnabled: false, sshHost: '', sshPort: '22', sshUser: '',
      sshAuth: 'password' as const, sshKeyPath: '', sshJumps: [], sslMode: '' as const, sslCA: '', sslCert: 'c.pem', sslKey: '',
      cloudSqlEnabled: true, cloudSqlInstance: 'p:r:i', cloudSqlIpType: 'private' as const, cloudSqlIam: false, cloudSqlCredentials: '', options: [],
    }
    expect(validateDraft(base)).toEqual({})
    expect(Object.keys(validateDraft({ ...base, sshEnabled: true }))).toEqual(['sshHost', 'sshUser'])
    expect(validateDraft({ ...base, options: [{ key: 'user', value: 'x' }] }).options).toBeDefined()
    expect(Object.keys(validateDraft({ ...base, cloudSqlEnabled: false })).sort()).toEqual(['host', 'port', 'sslKey'])
  })
})
