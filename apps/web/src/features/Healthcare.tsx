import { SalesAccessGate } from './sales/SalesAccessGate';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useLocation } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  ClipboardList,
  ClipboardPlus,
  FileSpreadsheet,
  FileText,
  HeartPulse,
  MapPin,
  PackageCheck,
  Phone,
  Pill,
  Plus,
  Printer,
  Search,
  ShieldAlert,
  Sparkles,
  Stethoscope,
  Thermometer,
  Trash2,
  UserCheck,
  UserPlus,
  UserRound,
  Users,
} from 'lucide-react';
import {
  type Permission,
  type Patient,
  type PatientProfile,
  type Consultation,
  type Prescription,
  type PrescriptionInput,
  type MedicineOption,
  type VitalsInput,
  patientSchema,
  consultationSchema,
  prescriptionSchema,
} from '@medimart/shared';
import { useApp } from '../lib/context';
import { errorMessage } from '../lib/api';
import { Badge, Button, PageHeading } from '../components/ui';
import { useAsync } from './inventory/lib';
import { ErrorBlock, LoadingBlock } from './inventory/shared';

const now = () => new Date().toISOString();
const localDateTime = (iso: string) => {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="health-field">
      <span>{label}</span>
      {children}
      {hint && <small className="health-field-hint">{hint}</small>}
    </label>
  );
}

const nav: [string, string, Permission, typeof Users][] = [
  ['/patients', 'Patients', 'patients.view', Users],
  ['/patients/new', 'Register Patient', 'patients.register', UserPlus],
  ['/consultations', 'Consultations', 'consultations.view', Stethoscope],
  ['/consultations/new', 'New Consultation', 'consultations.create', ClipboardList],
  ['/prescriptions', 'Prescriptions', 'prescriptions.view', ClipboardPlus],
  ['/dispensing', 'Dispensing', 'prescriptions.dispense', Pill],
  ['/patient-reports', 'Patient Reports', 'patients.reports', FileSpreadsheet],
];

export function HealthcarePage() {
  const { user } = useApp();
  const location = useLocation();
  const { id } = useParams();
  const path = location.pathname;
  const permission: Permission =
    path === '/patients/new'
      ? 'patients.register'
      : path.endsWith('/edit')
        ? 'patients.edit'
        : path.startsWith('/patients')
          ? 'patients.view'
          : path === '/consultations/new'
            ? 'consultations.create'
            : path.startsWith('/consultations')
              ? 'consultations.view'
              : path === '/dispensing'
                ? 'prescriptions.dispense'
                : path === '/patient-reports'
                  ? 'patients.reports'
                  : 'prescriptions.view';
  if (!user?.permissions.includes(permission))
    return (
      <SalesAccessGate
        eyebrow="Healthcare"
        title={
          path.startsWith('/prescriptions')
            ? 'Prescriptions'
            : path.startsWith('/consultations')
              ? 'Consultations'
              : path.startsWith('/patients')
                ? 'Patients'
                : 'Healthcare'
        }
        description="Confidential patient records require individual authenticated access."
        permission={permission}
      />
    );
  return (
    <div className="healthcare">
      <nav className="health-nav" aria-label="Healthcare">
        {nav
          .filter(([, , p]) => user.permissions.includes(p))
          .map(([url, label, , Icon]) => (
            <Link key={url} to={url} className={path === url ? 'active' : ''}>
              <Icon size={15} />
              <span>{label}</span>
            </Link>
          ))}
      </nav>
      {path === '/patients/new' ? (
        <PatientForm />
      ) : path.endsWith('/edit') ? (
        <PatientEditor id={id!} />
      ) : path.startsWith('/patients/') ? (
        <Profile id={id!} />
      ) : path === '/patients' ? (
        <Directory />
      ) : path === '/consultations/new' ? (
        <ConsultationForm />
      ) : path === '/consultations' ? (
        <RecordList kind="consultations" />
      ) : path === '/prescriptions/new' ? (
        <PrescriptionForm />
      ) : path.startsWith('/prescriptions/') ? (
        <PrescriptionDetail id={id!} />
      ) : path === '/patient-reports' ? (
        <PatientReports />
      ) : (
        <RecordList kind="prescriptions" dispensing={path === '/dispensing'} />
      )}
    </div>
  );
}

function PatientPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { api } = useApp();
  const [search, setSearch] = useState('');
  const patients = useAsync(
    () => api.request<{ items: Patient[] }>(`/api/patients?search=${encodeURIComponent(search)}`),
    [search],
  );
  return (
    <div className="health-grid-2">
      <Field label="Find patient by name, phone or ID">
        <input
          placeholder="Type name, phone or PAT-..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </Field>
      <Field label="Patient">
        <select required value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Select patient</option>
          {patients.data?.items.map((p) => (
            <option key={p.id} value={p.id}>
              {p.fullName} · {p.patientCode}
            </option>
          ))}
        </select>
      </Field>
      {patients.error && <ErrorBlock message={patients.error} />}
    </div>
  );
}

function Directory() {
  const { api, user } = useApp();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const patients = useAsync(
    () =>
      api.request<{ items: Patient[] }>(
        `/api/patients?search=${encodeURIComponent(search)}&page=${page}`,
      ),
    [search, page],
  );
  return (
    <>
      <PageHeading
        eyebrow="Healthcare"
        title="Patients"
        description="Confidential patient directory — strictly separated from retail customer accounts."
        action={
          user?.permissions.includes('patients.register') ? (
            <Link className="button button-primary" to="/patients/new">
              <UserPlus size={16} /> Register patient
            </Link>
          ) : undefined
        }
      />
      <section className="health-section-card tone-ocean">
        <div className="health-search-bar">
          <Search size={18} />
          <Field label="Search patients by name, phone or patient ID">
            <input
              placeholder="Search full name, phone number or patient code…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </Field>
        </div>
      </section>
      {patients.error && <ErrorBlock message={patients.error} />}
      <div className="health-cards">
        {patients.data?.items.map((p) => (
          <Link className="health-card health-patient-tile" key={p.id} to={`/patients/${p.id}`}>
            <div className="health-patient-top">
              <span className="health-avatar-badge">
                {p.fullName
                  .split(' ')
                  .slice(0, 2)
                  .map((part) => part[0])
                  .join('')
                  .toUpperCase()}
              </span>
              <div>
                <h3>{p.fullName}</h3>
                <span className="health-code-pill">{p.patientCode}</span>
              </div>
            </div>
            <div className="health-patient-meta">
              <span>
                <Phone size={13} /> {p.phone || 'No phone recorded'}
              </span>
              <span>
                <UserRound size={13} /> {p.gender}
                {p.dateOfBirth
                  ? ` · DOB ${p.dateOfBirth}`
                  : p.age !== null
                    ? ` · Age ${p.age}`
                    : ''}
              </span>
            </div>
            <small className="muted">
              Registered {new Date(p.registeredAt).toLocaleDateString()}
            </small>
          </Link>
        ))}
      </div>
      {patients.loading && <LoadingBlock />}
      {patients.data?.items.length === 0 && (
        <div className="health-empty-box">
          <Users size={26} />
          <h3>No matching patients found</h3>
          <p>Try a different name, phone number, or register a new patient record.</p>
        </div>
      )}
      <Pager page={page} setPage={setPage} more={patients.data?.items.length === 50} />
    </>
  );
}

function Pager({
  page,
  setPage,
  more,
}: {
  page: number;
  setPage: (n: number) => void;
  more: boolean;
}) {
  return (
    <div className="health-actions">
      <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
        Previous
      </Button>
      <span className="health-page-indicator">Page {page}</span>
      <Button variant="secondary" disabled={!more} onClick={() => setPage(page + 1)}>
        Next
      </Button>
    </div>
  );
}

function PatientEditor({ id }: { id: string }) {
  const { api } = useApp();
  const data = useAsync(() => api.request<PatientProfile>(`/api/patients/${id}`), [id]);
  return data.data ? (
    <PatientForm initial={data.data.patient} />
  ) : data.error ? (
    <ErrorBlock message={data.error} />
  ) : (
    <LoadingBlock />
  );
}

function PatientForm({ initial }: { initial?: Patient }) {
  const { api, notify, user } = useApp();
  const navigate = useNavigate();
  const [value, setValue] = useState(
    initial ?? {
      fullName: '',
      dateOfBirth: null,
      age: null,
      gender: 'unspecified',
      phone: '',
      address: '',
      emergencyContact: '',
      medicalHistory: '',
      allergies: '',
      conditions: '',
      notes: '',
      customerId: null,
      duplicateReason: '',
    },
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const change = (key: string, v: unknown) => setValue((old) => ({ ...old, [key]: v }));
  const [customerSearch, setCustomerSearch] = useState('');
  const userCanCustomers = Boolean(user?.permissions.includes('customers.view'));
  const customers = useAsync(
    () =>
      userCanCustomers
        ? api.request<{ items: { id: string; fullName: string }[] }>(
            `/api/customers?search=${encodeURIComponent(customerSearch)}`,
          )
        : Promise.resolve({ items: [] }),
    [customerSearch, userCanCustomers],
  );

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const input = patientSchema.parse(
        Object.fromEntries(
          Object.entries(value).filter(
            ([key]) => !['id', 'patientCode', 'registeredAt', 'updatedAt'].includes(key),
          ),
        ),
      );
      const p = await api.request<Patient>(
        initial ? `/api/patients/${initial.id}` : '/api/patients',
        initial ? 'PUT' : 'POST',
        input,
      );
      notify('Patient record saved');
      navigate(`/patients/${p.id}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeading
        eyebrow="Healthcare"
        title={initial ? 'Edit Patient' : 'Register Patient'}
        description="Grouped clinical intake — check existing records before registering a new file."
      />
      <form className="health-form health-grouped-form" onSubmit={save}>
        <section className="health-section-card tone-ocean">
          <header className="health-section-header">
            <span className="health-section-icon tone-ocean">
              <UserRound size={18} />
            </span>
            <div>
              <h2>1 · Identity &amp; Demographics</h2>
              <p>Core patient identification and age details.</p>
            </div>
          </header>
          <div className="health-grid-2">
            <Field label="Full name">
              <input
                required
                placeholder="e.g. Amina Abdullahi"
                value={value.fullName}
                onChange={(e) => change('fullName', e.target.value)}
              />
            </Field>
            <Field label="Gender">
              <select value={value.gender} onChange={(e) => change('gender', e.target.value)}>
                {['unspecified', 'female', 'male', 'other'].map((g) => (
                  <option key={g}>{g}</option>
                ))}
              </select>
            </Field>
            <Field label="Date of birth">
              <input
                type="date"
                value={value.dateOfBirth ?? ''}
                onChange={(e) => change('dateOfBirth', e.target.value || null)}
              />
            </Field>
            <Field label="Age (if birth date unknown)">
              <input
                type="number"
                min="0"
                max="130"
                value={value.age ?? ''}
                onChange={(e) =>
                  change('age', e.target.value === '' ? null : Number(e.target.value))
                }
              />
            </Field>
          </div>
        </section>

        <section className="health-section-card tone-teal">
          <header className="health-section-header">
            <span className="health-section-icon tone-teal">
              <Phone size={18} />
            </span>
            <div>
              <h2>2 · Contact &amp; Emergency Next-of-Kin</h2>
              <p>Direct telephone, home address and emergency contact details.</p>
            </div>
          </header>
          <div className="health-grid-2">
            <Field label="Phone number">
              <input
                type="tel"
                placeholder="080..."
                value={value.phone}
                onChange={(e) => change('phone', e.target.value)}
              />
            </Field>
            <Field label="Emergency contact (name, relationship and phone)">
              <textarea
                rows={2}
                value={String(value.emergencyContact ?? '')}
                onChange={(e) => change('emergencyContact', e.target.value)}
              />
            </Field>
          </div>
          <Field label="Address">
            <textarea
              rows={2}
              value={String(value.address ?? '')}
              onChange={(e) => change('address', e.target.value)}
            />
          </Field>
        </section>

        <section className="health-section-card tone-coral">
          <header className="health-section-header">
            <span className="health-section-icon tone-coral">
              <ShieldAlert size={18} />
            </span>
            <div>
              <h2>3 · Allergies, Conditions &amp; Clinical Background</h2>
              <p>Highlighted during prescribing and FEFO pharmacy dispensing.</p>
            </div>
          </header>
          <Field label="Known allergies (record unknown or none known explicitly)">
            <textarea
              rows={2}
              placeholder="e.g. Penicillin rash, or 'No known drug allergies'"
              value={String(value.allergies ?? '')}
              onChange={(e) => change('allergies', e.target.value)}
            />
          </Field>
          <div className="health-grid-2">
            <Field label="Existing medical conditions">
              <textarea
                rows={3}
                value={String(value.conditions ?? '')}
                onChange={(e) => change('conditions', e.target.value)}
              />
            </Field>
            <Field label="Relevant medical history">
              <textarea
                rows={3}
                value={String(value.medicalHistory ?? '')}
                onChange={(e) => change('medicalHistory', e.target.value)}
              />
            </Field>
          </div>
          <Field label="Relevant notes">
            <textarea
              rows={2}
              value={String(value.notes ?? '')}
              onChange={(e) => change('notes', e.target.value)}
            />
          </Field>
        </section>

        <section className="health-section-card tone-violet">
          <header className="health-section-header">
            <span className="health-section-icon tone-violet">
              <UserCheck size={18} />
            </span>
            <div>
              <h2>4 · Billing Account Link &amp; Duplicate Safeguard</h2>
              <p>
                Select an existing account, or let MediMart match name and phone or create a billing
                account.
              </p>
            </div>
          </header>
          {userCanCustomers && (
            <div className="health-grid-2">
              <Field label="Search customer payment accounts (optional)">
                <input value={customerSearch} onChange={(e) => setCustomerSearch(e.target.value)} />
              </Field>
              <Field label="Linked customer payment account">
                <select
                  value={value.customerId ?? ''}
                  onChange={(e) => change('customerId', e.target.value || null)}
                >
                  <option value="">Automatic billing account</option>
                  {customers.data?.items.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.fullName}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}
          <Field label="Reason this is a distinct patient (only if duplicate warning)">
            <textarea
              rows={2}
              value={String(value.duplicateReason ?? '')}
              onChange={(e) => change('duplicateReason', e.target.value)}
            />
          </Field>
        </section>

        {error && <ErrorBlock message={error} />}
        <div className="health-submit-bar">
          <Button type="submit" disabled={busy}>
            <CheckCircle2 size={16} /> Save patient
          </Button>
        </div>
      </form>
    </>
  );
}

function Profile({ id }: { id: string }) {
  const { api, user } = useApp();
  const data = useAsync(() => api.request<PatientProfile>(`/api/patients/${id}`), [id]);
  if (!data.data) return data.error ? <ErrorBlock message={data.error} /> : <LoadingBlock />;
  const { patient: p, consultations, vitals, prescriptions } = data.data;
  return (
    <>
      <PageHeading
        eyebrow={p.patientCode}
        title={p.fullName}
        description={`Registered ${new Date(p.registeredAt).toLocaleDateString()}`}
        action={
          <div className="health-actions">
            {user?.permissions.includes('patients.edit') && (
              <Link className="button button-secondary" to={`/patients/${id}/edit`}>
                Edit patient
              </Link>
            )}
            {user?.permissions.includes('consultations.create') && (
              <Link className="button button-primary" to={`/consultations/new?patientId=${id}`}>
                <Stethoscope size={15} /> New consultation
              </Link>
            )}
            {user?.permissions.includes('prescriptions.create') && (
              <Link className="button button-secondary" to={`/prescriptions/new?patientId=${id}`}>
                <ClipboardPlus size={15} /> Create prescription
              </Link>
            )}
          </div>
        }
      />

      <div className="health-profile-banner">
        <section className="health-section-card tone-ocean">
          <header className="health-section-header">
            <span className="health-section-icon tone-ocean">
              <UserRound size={18} />
            </span>
            <div>
              <h2>Personal &amp; Contact Summary</h2>
              <p>Verified demographic and emergency details.</p>
            </div>
          </header>
          <div className="health-kv-grid">
            <div className="health-kv">
              <span>Demographics</span>
              <strong>
                {p.gender} · {p.dateOfBirth ?? `Age ${p.age ?? 'Not recorded'}`}
              </strong>
            </div>
            <div className="health-kv">
              <span>
                <Phone size={13} /> Phone
              </span>
              <strong>{p.phone || 'No phone recorded'}</strong>
            </div>
            <div className="health-kv">
              <span>
                <MapPin size={13} /> Address
              </span>
              <strong>{p.address || 'Not recorded'}</strong>
            </div>
            <div className="health-kv">
              <span>Emergency contact</span>
              <strong>{p.emergencyContact || 'Not recorded'}</strong>
            </div>
            <div className="health-kv">
              <span>Linked POS customer</span>
              {p.customerId && user?.permissions.includes('pos.access') && (
                <Link className="text-link" to={`/pos?customerId=${p.customerId}`}>
                  Start sale
                </Link>
              )}
              <strong>{p.customerId ?? 'Not linked'}</strong>
            </div>
          </div>
        </section>

        <section className="health-section-card tone-coral">
          <header className="health-section-header">
            <span className="health-section-icon tone-coral">
              <ShieldAlert size={18} />
            </span>
            <div>
              <h2>Clinical Safety &amp; History</h2>
              <p>Check before prescribing or dispensing medicine.</p>
            </div>
          </header>
          <div className="health-warning">
            <strong>
              <AlertTriangle size={15} /> Known Allergies:
            </strong>{' '}
            <span>{p.allergies || 'Not recorded — verify before prescribing or dispensing'}</span>
          </div>
          <div className="health-kv-grid">
            <div className="health-kv">
              <span>Existing conditions</span>
              <strong>{p.conditions || 'Not recorded'}</strong>
            </div>
            <div className="health-kv">
              <span>Medical history</span>
              <strong>{p.medicalHistory || 'Not recorded'}</strong>
            </div>
            {p.notes && (
              <div className="health-kv">
                <span>Clinical notes</span>
                <strong>{p.notes}</strong>
              </div>
            )}
          </div>
        </section>
      </div>

      {user?.permissions.includes('vitals.record') && (
        <VitalsForm patientId={id} onSave={data.reload} />
      )}

      <div className="health-timeline-heading">
        <Activity size={18} />
        <h2>Patient timeline · Latest first</h2>
      </div>

      {[
        ...(consultations ?? []).map((c) => ({
          date: c.consultedAt,
          key: c.id,
          node: <ConsultationCard c={c} />,
        })),
        ...(vitals ?? []).map((v) => ({
          date: v.measuredAt,
          key: v.id,
          node: (
            <div className="health-vitals-entry">
              <div className="health-entry-header">
                <span className="health-section-icon tone-teal">
                  <Thermometer size={17} />
                </span>
                <div>
                  <h3>Vital signs</h3>
                  <small className="muted">{new Date(v.measuredAt).toLocaleString()}</small>
                </div>
              </div>
              <div className="health-vitals">
                {Object.entries(vitalLabels).map(
                  ([k, label]) =>
                    v[k as keyof VitalsInput] !== null && (
                      <span className="health-vital-chip" key={k}>
                        {label}: {String(v[k as keyof VitalsInput])}
                      </span>
                    ),
                )}
                {v.bmi !== null && (
                  <span className="health-vital-chip tone-violet">
                    BMI: {v.bmi} kg/m² (interpret for age and clinical context)
                  </span>
                )}
              </div>
            </div>
          ),
        })),
        ...(prescriptions ?? []).map((r) => ({
          date: r.prescribedAt,
          key: r.id,
          node: <RxCard rx={r} />,
        })),
      ]
        .sort((a, b) => b.date.localeCompare(a.date))
        .map((i) => (
          <section className="health-card health-timeline-card" key={i.key}>
            {i.node}
          </section>
        ))}
      {!consultations && (
        <p className="muted">Consultation history is restricted to authorized clinical staff.</p>
      )}
    </>
  );
}

const vitalLabels = {
  systolic: 'Systolic BP (mmHg)',
  diastolic: 'Diastolic BP (mmHg)',
  temperature: 'Temperature (°C)',
  pulse: 'Pulse (beats/min)',
  respiratoryRate: 'Respiratory rate (breaths/min)',
  oxygenSaturation: 'Oxygen saturation (%)',
  weight: 'Weight (kg)',
  height: 'Height (cm)',
};

function VitalsForm({ patientId, onSave }: { patientId: string; onSave: () => void }) {
  const { api } = useApp();
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.request(`/api/patients/${patientId}/vitals`, 'POST', {
        measuredAt: values.measuredAt ? new Date(values.measuredAt).toISOString() : now(),
        ...Object.fromEntries(
          Object.keys(vitalLabels).map((k) => [k, values[k] ? Number(values[k]) : null]),
        ),
      });
      setValues({});
      setError('');
      onSave();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="health-card health-vitals-drawer">
      <summary>Record vital signs</summary>
      <form className="health-form" onSubmit={save}>
        <Field label="Measurement date and time">
          <input
            type="datetime-local"
            value={values.measuredAt ?? ''}
            onChange={(e) => setValues({ ...values, measuredAt: e.target.value })}
          />
        </Field>
        <div className="health-vitals-input-grid">
          {Object.entries(vitalLabels).map(([key, label]) => (
            <Field key={key} label={label}>
              <input
                type="number"
                step="any"
                value={values[key] ?? ''}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
              />
            </Field>
          ))}
        </div>
        <p className="muted small">Leave unmeasured values blank. No value will be invented.</p>
        {error && <ErrorBlock message={error} />}
        <Button disabled={busy} type="submit">
          <HeartPulse size={15} /> Save vital signs
        </Button>
      </form>
    </details>
  );
}

const consultationGroups: Array<{
  title: string;
  subtitle: string;
  tone: 'coral' | 'teal' | 'violet' | 'emerald';
  icon: typeof Stethoscope;
  fields: Array<{ key: keyof Consultation; label: string; placeholder: string }>;
}> = [
  {
    title: '1 · Presenting Complaints & History',
    subtitle: 'Why the patient came in today and relevant background history.',
    tone: 'coral',
    icon: HeartPulse,
    fields: [
      {
        key: 'complaints',
        label: 'Presenting complaints',
        placeholder: 'Chief symptoms, onset and severity in the patient’s words…',
      },
      {
        key: 'presentingHistory',
        label: 'History of presenting complaints',
        placeholder: 'Progression, relieving/aggravating factors, prior medications taken…',
      },
      {
        key: 'medicalHistory',
        label: 'Relevant medical history',
        placeholder: 'Relevant past illnesses, surgeries or family history…',
      },
    ],
  },
  {
    title: '2 · Physical Examination & Clinical Impression',
    subtitle: 'Objective examination findings and documented professional assessment.',
    tone: 'violet',
    icon: Stethoscope,
    fields: [
      {
        key: 'examination',
        label: 'Examination findings',
        placeholder: 'General appearance, systemic examination findings…',
      },
      {
        key: 'impression',
        label: 'Assessment / documented clinical impression',
        placeholder: 'Working clinical impression or differential assessment…',
      },
    ],
  },
  {
    title: '3 · Treatment Plan, Follow-up & Notes',
    subtitle: 'Management plan, safety-net advice, review date and additional remarks.',
    tone: 'emerald',
    icon: ClipboardCheck,
    fields: [
      {
        key: 'treatmentPlan',
        label: 'Treatment plan',
        placeholder: 'Pharmacological / non-pharmacological management, counselling…',
      },
      {
        key: 'followUp',
        label: 'Follow-up instructions',
        placeholder: 'When to return, red-flag symptoms to watch out for…',
      },
      {
        key: 'notes',
        label: 'Relevant notes',
        placeholder: 'Additional clinical or referral notes…',
      },
    ],
  },
];

function ConsultationCard({ c }: { c: Consultation }) {
  return (
    <div className="consultation-structured-card">
      <header className="consultation-card-header">
        <div className="consultation-card-title">
          <span className="health-section-icon tone-violet">
            <Stethoscope size={18} />
          </span>
          <div>
            <h3>Consultation · {new Date(c.consultedAt).toLocaleString()}</h3>
            <p className="muted small">
              Responsible professional: <strong>{c.professionalName}</strong>
            </p>
          </div>
        </div>
        <div className="consultation-card-links">
          <Link className="button button-secondary" to={`/patients/${c.patientId}`}>
            <UserRound size={14} /> Patient profile
          </Link>
          <Link
            className="button button-primary"
            to={`/prescriptions/new?patientId=${c.patientId}&consultationId=${c.id}`}
          >
            <ClipboardPlus size={14} /> Create prescription for this consultation
          </Link>
        </div>
      </header>

      <div className="consultation-domains-grid">
        {consultationGroups.map((group) => {
          const Icon = group.icon;
          return (
            <div key={group.title} className={`consultation-domain-box tone-${group.tone}`}>
              <div className="consultation-domain-head">
                <span className={`health-section-icon tone-${group.tone}`}>
                  <Icon size={15} />
                </span>
                <h4>{group.title}</h4>
              </div>
              <div className="consultation-domain-fields">
                {group.fields.map((field) => {
                  const raw = String(c[field.key] ?? '').trim();
                  return (
                    <div key={String(field.key)} className="consultation-field-item">
                      <strong>{field.label}</strong>
                      <p className={raw ? '' : 'is-empty'}>{raw || 'Not recorded'}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ConsultationForm() {
  const { api, user } = useApp();
  const navigate = useNavigate();
  const [value, setValue] = useState({
    patientId: new URLSearchParams(useLocation().search).get('patientId') ?? '',
    consultedAt: now(),
    complaints: '',
    presentingHistory: '',
    medicalHistory: '',
    examination: '',
    impression: '',
    treatmentPlan: '',
    followUp: '',
    notes: '',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const selectedProfile = useAsync(
    () =>
      value.patientId
        ? api.request<PatientProfile>(`/api/patients/${value.patientId}`)
        : Promise.resolve(null),
    [value.patientId],
  );

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const c = await api.request<Consultation>(
        '/api/consultations',
        'POST',
        consultationSchema.parse(value),
      );
      navigate(`/patients/${c.patientId}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageHeading
        eyebrow="Healthcare"
        title="New Consultation"
        description="Structured clinical encounter — grouped into History, Examination/Impression, and Treatment Plan."
      />

      <div className="consultation-clinician-banner">
        <span className="health-section-icon tone-violet">
          <Stethoscope size={18} />
        </span>
        <div>
          <strong>Responsible clinician: {user?.fullName}</strong>
          <small>
            Document professional clinical judgement clearly. MediMart never invents diagnoses or
            clinical recommendations.
          </small>
        </div>
      </div>

      <form className="health-form health-grouped-form" onSubmit={save}>
        <section className="health-section-card tone-ocean">
          <header className="health-section-header">
            <span className="health-section-icon tone-ocean">
              <CalendarClock size={18} />
            </span>
            <div>
              <h2>Encounter Context &amp; Patient</h2>
              <p>Select the patient and verify encounter timestamp before recording notes.</p>
            </div>
          </header>
          <PatientPicker
            value={value.patientId}
            onChange={(patientId) => setValue({ ...value, patientId })}
          />
          {selectedProfile.data && (
            <div className="health-warning">
              <strong>
                <AlertTriangle size={15} /> Patient Safety Snapshot (
                {selectedProfile.data.patient.fullName}):
              </strong>{' '}
              Allergies: {selectedProfile.data.patient.allergies || 'Not recorded — verify'} ·
              Conditions: {selectedProfile.data.patient.conditions || 'None recorded'}
            </div>
          )}
          <Field label="Consultation date and time">
            <input
              required
              type="datetime-local"
              value={localDateTime(value.consultedAt)}
              onChange={(e) =>
                setValue({
                  ...value,
                  consultedAt: e.target.value
                    ? new Date(e.target.value).toISOString()
                    : value.consultedAt,
                })
              }
            />
          </Field>
        </section>

        {consultationGroups.map((group) => {
          const Icon = group.icon;
          return (
            <section key={group.title} className={`health-section-card tone-${group.tone}`}>
              <header className="health-section-header">
                <span className={`health-section-icon tone-${group.tone}`}>
                  <Icon size={18} />
                </span>
                <div>
                  <h2>{group.title}</h2>
                  <p>{group.subtitle}</p>
                </div>
              </header>
              <div className="health-grouped-fields">
                {group.fields.map((field) => (
                  <Field key={String(field.key)} label={field.label}>
                    <textarea
                      rows={3}
                      placeholder={field.placeholder}
                      value={String(value[field.key as keyof typeof value] ?? '')}
                      onChange={(e) => setValue({ ...value, [field.key]: e.target.value })}
                    />
                  </Field>
                ))}
              </div>
            </section>
          );
        })}

        {error && <ErrorBlock message={error} />}
        <div className="health-submit-bar">
          <Button disabled={busy} type="submit">
            <CheckCircle2 size={16} /> Save consultation
          </Button>
        </div>
      </form>
    </>
  );
}

function rxStatusTone(status: string): 'green' | 'amber' | 'neutral' {
  if (status === 'dispensed' || status === 'authorized') return 'green';
  if (status === 'partial' || status === 'draft') return 'amber';
  return 'neutral';
}

function RxCard({ rx }: { rx: Prescription }) {
  return (
    <div className="rx-structured-card">
      <div className="rx-card-head">
        <div className="consultation-card-title">
          <span className="health-section-icon tone-emerald">
            <Pill size={18} />
          </span>
          <div>
            <h3>
              Prescription · <Badge tone={rxStatusTone(rx.status)}>{rx.status}</Badge>
            </h3>
            <p className="muted small">
              {new Date(rx.prescribedAt).toLocaleString()} · Prescriber: {rx.prescriberName}
            </p>
          </div>
        </div>
        <Link className="button button-secondary" to={`/prescriptions/${rx.id}`}>
          <FileText size={14} /> View prescription
        </Link>
      </div>
      <div className="rx-item-pills">
        {rx.items.map((i) => (
          <span key={i.id} className="rx-item-pill">
            <Pill size={13} /> {i.medicineName}:{' '}
            <strong>
              {i.dispensed}/{i.quantity}
            </strong>{' '}
            dispensed
          </span>
        ))}
      </div>
    </div>
  );
}

function RecordList({
  kind,
  dispensing = false,
}: {
  kind: 'consultations' | 'prescriptions';
  dispensing?: boolean;
}) {
  const { api, user } = useApp();
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [status, setStatus] = useState(dispensing ? 'outstanding' : '');
  const [page, setPage] = useState(1);
  const data = useAsync(
    () =>
      api.request<{ items: (Consultation | Prescription)[] }>(
        `/api/${kind}?search=${encodeURIComponent(search)}${from ? `&from=${from}` : ''}${to ? `&to=${to}` : ''}${status ? `&status=${status}` : ''}&page=${page}`,
      ),
    [kind, search, from, to, status, page],
  );
  return (
    <>
      <PageHeading
        eyebrow="Healthcare"
        title={
          dispensing ? 'Dispensing' : kind === 'consultations' ? 'Consultations' : 'Prescriptions'
        }
        description={
          dispensing
            ? 'Authorized prescriptions ready for FEFO batch verification and counter dispensing.'
            : kind === 'consultations'
              ? 'Structured clinical encounters grouped by complaint, examination and treatment plan.'
              : 'Track draft, authorized, partial and dispensed prescriptions.'
        }
        action={
          <div className="health-actions">
            {kind === 'consultations' && user?.permissions.includes('consultations.create') && (
              <Link className="button button-primary" to="/consultations/new">
                <Plus size={15} /> New consultation
              </Link>
            )}
            {kind === 'prescriptions' && user?.permissions.includes('prescriptions.create') && (
              <Link className="button button-primary" to="/prescriptions/new">
                <Plus size={15} /> Create prescription
              </Link>
            )}
          </div>
        }
      />
      <section className="health-section-card tone-ocean">
        <div className="health-filters">
          <Field label="Patient name or ID">
            <input
              placeholder="Search patient…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </Field>
          <Field label="From date">
            <input
              type="date"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setPage(1);
              }}
            />
          </Field>
          <Field label="To date">
            <input
              type="date"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setPage(1);
              }}
            />
          </Field>
          {kind === 'prescriptions' && (
            <Field label="Prescription status">
              <select
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(1);
                }}
              >
                {[
                  '',
                  'draft',
                  'authorized',
                  'partial',
                  'dispensed',
                  'cancelled',
                  'outstanding',
                ].map((s) => (
                  <option key={s} value={s}>
                    {s || 'All statuses'}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      </section>
      {data.error && <ErrorBlock message={data.error} />}
      <div className="health-record-stack">
        {data.data?.items.map((r) => (
          <section className="health-card" key={r.id}>
            {kind === 'consultations' ? (
              <ConsultationCard c={r as Consultation} />
            ) : (
              <RxCard rx={r as Prescription} />
            )}
          </section>
        ))}
      </div>
      {data.data?.items.length === 0 && (
        <div className="health-empty-box">
          <Sparkles size={24} />
          <h3>No records found</h3>
          <p>Adjust your search or date filters, or create a new clinical record.</p>
        </div>
      )}
      <Pager page={page} setPage={setPage} more={data.data?.items.length === 50} />
    </>
  );
}

function PrescriptionForm({ initial, onSave }: { initial?: Prescription; onSave?: () => void }) {
  const { api } = useApp();
  const navigate = useNavigate();
  const query = new URLSearchParams(useLocation().search);
  const [value, setValue] = useState<PrescriptionInput>(
    initial ?? {
      patientId: query.get('patientId') ?? '',
      consultationId: query.get('consultationId'),
      prescribedAt: now(),
      items: [],
    },
  );
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const medicines = useAsync(
    () =>
      api.request<{ items: MedicineOption[] }>(
        `/api/healthcare/medicines?search=${encodeURIComponent(search)}`,
      ),
    [search],
  );
  const profile = useAsync(
    () =>
      value.patientId
        ? api.request<PatientProfile>(`/api/patients/${value.patientId}`)
        : Promise.resolve(null),
    [value.patientId],
  );
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const payload = prescriptionSchema.parse({
        patientId: value.patientId,
        consultationId: value.consultationId,
        prescribedAt: value.prescribedAt,
        items: value.items.map(
          ({
            productId,
            strength,
            dosage,
            route,
            frequency,
            duration,
            quantity,
            instructions,
          }) => ({
            productId,
            strength,
            dosage,
            route,
            frequency,
            duration,
            quantity,
            instructions,
          }),
        ),
      });
      const result = await api.request<{ prescription: Prescription }>(
        initial ? `/api/prescriptions/${initial.id}` : '/api/prescriptions',
        initial ? 'PUT' : 'POST',
        payload,
      );
      if (onSave) onSave();
      else navigate(`/prescriptions/${result.prescription.id}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageHeading
        eyebrow="Professional prescribing"
        title={initial ? 'Edit prescription draft' : 'Create prescription'}
        description="Drafts do not deduct stock. Only qualified professionals may authorize prescriptions."
      />
      <form className="health-form health-grouped-form" onSubmit={save}>
        <section className="health-section-card tone-ocean">
          <header className="health-section-header">
            <span className="health-section-icon tone-ocean">
              <UserRound size={18} />
            </span>
            <div>
              <h2>1 · Patient &amp; Consultation Link</h2>
              <p>Select the patient, review allergies, and link an encounter if applicable.</p>
            </div>
          </header>
          <PatientPicker
            value={value.patientId}
            onChange={(patientId) => setValue({ ...value, patientId, consultationId: null })}
          />
          {profile.data && (
            <div className="health-warning">
              <strong>
                <AlertTriangle size={15} /> Safety Check:
              </strong>{' '}
              Allergies: {profile.data.patient.allergies || 'Not recorded — verify'}
              <br />
              Conditions: {profile.data.patient.conditions || 'Not recorded'}
            </div>
          )}
          <div className="health-grid-2">
            <Field label="Consultation reference (optional)">
              <select
                value={value.consultationId ?? ''}
                onChange={(e) => setValue({ ...value, consultationId: e.target.value || null })}
              >
                <option value="">No consultation reference</option>
                {profile.data?.consultations?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {new Date(c.consultedAt).toLocaleString()} · {c.complaints}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Prescription date and time">
              <input
                type="datetime-local"
                required
                value={localDateTime(value.prescribedAt)}
                onChange={(e) =>
                  setValue({
                    ...value,
                    prescribedAt: e.target.value
                      ? new Date(e.target.value).toISOString()
                      : value.prescribedAt,
                  })
                }
              />
            </Field>
          </div>
        </section>

        <section className="health-section-card tone-emerald">
          <header className="health-section-header">
            <span className="health-section-icon tone-emerald">
              <Pill size={18} />
            </span>
            <div>
              <h2>2 · Medicine Selection &amp; Regimen</h2>
              <p>Search the live pharmacy catalogue and specify regimen &amp; base units.</p>
            </div>
          </header>
          <div className="health-grid-2">
            <Field label="Search medicine catalogue">
              <input
                placeholder="Type medicine or generic name…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </Field>
            <Field label="Add medicine">
              <select
                value=""
                onChange={(e) => {
                  if (e.target.value)
                    setValue({
                      ...value,
                      items: [
                        ...value.items,
                        {
                          productId: e.target.value,
                          strength: '',
                          dosage: '',
                          route: '',
                          frequency: '',
                          duration: '',
                          quantity: 1,
                          instructions: '',
                        },
                      ],
                    });
                }}
              >
                <option value="">Select medicine</option>
                {medicines.data?.items.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.available} available base units
                  </option>
                ))}
              </select>
            </Field>
          </div>

          {value.items.map((item, index) => (
            <fieldset className="health-card health-rx-fieldset" key={index}>
              <legend>
                <Pill size={14} />{' '}
                {medicines.data?.items.find((m) => m.id === item.productId)?.name ??
                  'Selected medicine'}
              </legend>
              <MedicineWarningEditor
                key={`${item.productId}:${medicines.data?.items.find((m) => m.id === item.productId)?.warnings ?? ''}`}
                productId={item.productId}
                initial={medicines.data?.items.find((m) => m.id === item.productId)?.warnings ?? ''}
              />
              <div className="health-grid-2">
                {Object.entries({
                  strength: 'Strength',
                  dosage: 'Dosage',
                  route: 'Route of administration',
                  frequency: 'Frequency',
                  duration: 'Duration',
                  instructions: 'Instructions',
                }).map(([key, label]) => (
                  <Field key={key} label={label}>
                    <input
                      required={key !== 'instructions'}
                      value={String(item[key as keyof typeof item])}
                      onChange={(e) =>
                        setValue({
                          ...value,
                          items: value.items.map((i, n) =>
                            n === index ? { ...i, [key]: e.target.value } : i,
                          ),
                        })
                      }
                    />
                  </Field>
                ))}
              </div>
              <div className="health-rx-item-footer">
                <Field label="Quantity prescribed (base units)">
                  <input
                    required
                    min="1"
                    type="number"
                    value={item.quantity}
                    onChange={(e) =>
                      setValue({
                        ...value,
                        items: value.items.map((i, n) =>
                          n === index ? { ...i, quantity: Number(e.target.value) } : i,
                        ),
                      })
                    }
                  />
                </Field>
                <Button
                  variant="secondary"
                  onClick={() =>
                    setValue({ ...value, items: value.items.filter((_, n) => n !== index) })
                  }
                >
                  <Trash2 size={14} /> Remove medicine
                </Button>
              </div>
            </fieldset>
          ))}
        </section>

        {error && <ErrorBlock message={error} />}
        <div className="health-submit-bar">
          <Button type="submit" disabled={busy || !value.items.length}>
            <ClipboardPlus size={16} /> Save prescription draft
          </Button>
        </div>
      </form>
    </>
  );
}

type RxDetail = {
  prescription: Prescription;
  patient: Pick<Patient, 'id' | 'fullName' | 'patientCode' | 'dateOfBirth' | 'age'>;
  warnings: {
    allergies: string;
    conditions: string;
    medicalHistory: string;
    medicineWarnings: { name: string; description: string | null }[];
    notice: string;
  };
  dispensing: { id: string; dispensed_at: string; dispensed_by: string }[];
};

function PrescriptionDetail({ id }: { id: string }) {
  const { api, user } = useApp();
  const data = useAsync(() => api.request<RxDetail>(`/api/prescriptions/${id}`), [id]);
  const [error, setError] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [reason, setReason] = useState('');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [operationId, setOperationId] = useState(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const medicines = useAsync(
    () =>
      user?.permissions.includes('prescriptions.dispense')
        ? api.request<{ items: MedicineOption[] }>(`/api/healthcare/medicines?prescriptionId=${id}`)
        : Promise.resolve(null),
    [user?.id],
  );
  if (!data.data) return data.error ? <ErrorBlock message={data.error} /> : <LoadingBlock />;
  const { prescription: rx, warnings: w, dispensing } = data.data;
  const can = (p: Permission) => user?.permissions.includes(p);
  const isPrescriber =
    rx.prescriberId === user?.id && user?.roles.includes('healthcare_professional');
  async function act(action: string) {
    setBusy(true);
    setError('');
    try {
      await api.request(
        `/api/prescriptions/${id}/${action}`,
        'POST',
        action === 'authorize'
          ? { reviewedWarnings: reviewed }
          : action === 'cancel'
            ? { reason }
            : {
                operationId,
                reviewedWarnings: reviewed,
                items: rx.items
                  .filter((i) => Number(quantities[i.id]) > 0)
                  .map((i) => ({ itemId: i.id, quantity: Number(quantities[i.id]) })),
              },
      );
      if (action === 'dispense') {
        setOperationId(crypto.randomUUID());
        setQuantities({});
      }
      data.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  if (editing)
    return (
      <PrescriptionForm
        initial={rx}
        onSave={() => {
          setEditing(false);
          data.reload();
        }}
      />
    );
  return (
    <>
      <PageHeading
        eyebrow="Healthcare"
        title="Prescription"
        description={`${rx.status} · ${new Date(rx.prescribedAt).toLocaleString()}`}
        action={
          <div className="health-actions">
            <Button variant="secondary" onClick={() => window.print()}>
              <Printer size={15} /> Print prescription
            </Button>
            {rx.status === 'draft' && isPrescriber && can('prescriptions.create') && (
              <Button onClick={() => setEditing(true)}>Edit draft</Button>
            )}
          </div>
        }
      />

      <div className="print-prescription health-section-card tone-emerald">
        <header className="health-section-header">
          <span className="health-section-icon tone-emerald">
            <ClipboardCheck size={18} />
          </span>
          <div>
            <h2>MediMart · Prescription</h2>
            <p className="muted small">Reference: {rx.id}</p>
          </div>
          <Badge tone={rxStatusTone(rx.status)}>{rx.status}</Badge>
        </header>

        <div className="health-kv-grid">
          <div className="health-kv">
            <span>Patient</span>
            <strong>
              {data.data.patient.fullName} ({data.data.patient.patientCode}) ·{' '}
              {data.data.patient.dateOfBirth ?? `Age ${data.data.patient.age}`} ·{' '}
              <Link to={`/patients/${rx.patientId}`}>Patient profile</Link>
            </strong>
          </div>
          <div className="health-kv">
            <span>Prescriber</span>
            <strong>{rx.prescriberName}</strong>
          </div>
          <div className="health-kv">
            <span>Consultation</span>
            <strong>{rx.consultationId ?? 'Not linked'}</strong>
          </div>
        </div>

        <div className="health-rx-items-list">
          {rx.items.map((i) => (
            <section className="health-card health-rx-line" key={i.id}>
              <h3>
                <Pill size={16} /> {i.medicineName} · {i.strength}
              </h3>
              <p className="health-regimen-line">
                {i.dosage} · {i.route} · {i.frequency} · {i.duration}
              </p>
              <p className="health-qty-line">
                Quantity prescribed: {i.quantity} base units · Dispensed: {i.dispensed} · Remaining:{' '}
                {i.quantity - i.dispensed}
              </p>
              {i.instructions && <p className="muted">{i.instructions}</p>}
            </section>
          ))}
        </div>
      </div>

      <section className="health-section-card tone-coral">
        <header className="health-section-header">
          <span className="health-section-icon tone-coral">
            <ShieldAlert size={18} />
          </span>
          <div>
            <h3>Professional safety review</h3>
            <p>Review patient allergies, conditions and medicine warnings before proceeding.</p>
          </div>
        </header>
        <div className="health-warning">
          <p>
            <strong>Allergies:</strong> {w.allergies || 'Not recorded — verify with patient'}
          </p>
          <p>
            <strong>Conditions:</strong> {w.conditions || 'Not recorded'}
          </p>
          <p>
            <strong>History:</strong> {w.medicalHistory || 'Not recorded'}
          </p>
          {w.medicineWarnings.map((m, i) => (
            <p key={i}>
              <strong>{m.name}:</strong>{' '}
              {m.description ||
                'No catalogue warning recorded. Check professional medicine references.'}
            </p>
          ))}
          <p className="small muted">{w.notice}</p>
        </div>

        {['draft', 'authorized', 'partial'].includes(rx.status) && (
          <label className="health-checkbox-row">
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => setReviewed(e.target.checked)}
            />
            <span>I have reviewed current allergies, conditions and medicine warnings</span>
          </label>
        )}

        {rx.status === 'draft' && isPrescriber && can('prescriptions.authorize') && (
          <div className="health-actions">
            <Button disabled={busy || !reviewed} onClick={() => act('authorize')}>
              <CheckCircle2 size={16} /> Authorize prescription
            </Button>
          </div>
        )}
      </section>

      {['draft', 'authorized', 'partial'].includes(rx.status) &&
        can('prescriptions.cancel') &&
        user?.roles.includes('healthcare_professional') && (
          <div className="health-section-card tone-amber">
            <Field label="Cancellation reason">
              <textarea value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <Button
              variant="secondary"
              disabled={busy || reason.trim().length < 5}
              onClick={() => act('cancel')}
            >
              Cancel prescription
            </Button>
          </div>
        )}
      {rx.cancellationReason && (
        <div className="health-warning">Cancellation reason: {rx.cancellationReason}</div>
      )}

      {['authorized', 'partial'].includes(rx.status) && can('prescriptions.dispense') && (
        <section className="health-section-card tone-teal">
          <header className="health-section-header">
            <span className="health-section-icon tone-teal">
              <PackageCheck size={18} />
            </span>
            <div>
              <h2>Complete dispensing</h2>
              <p>FEFO automatically allocates earliest non-expired batches.</p>
            </div>
          </header>
          {can('sales.create') && (
            <div className="health-actions">
              <Link className="button button-primary" to={`/pos?prescriptionId=${rx.id}`}>
                Dispense and pay through POS
              </Link>
            </div>
          )}
          <p className="muted small">
            FEFO selects non-expired batches. Stock is deducted only after confirmation. Use POS
            checkout above if payment is required. Confirm dispensing below only for a stock-only
            issue; do not create a second sale for units already dispensed.
          </p>
          {rx.items
            .filter((i) => i.dispensed < i.quantity)
            .map((i) => {
              const m = medicines.data?.items.find((m) => m.id === i.productId);
              return (
                <div className="health-dispense-item" key={i.id}>
                  <Field label={`${i.medicineName} — quantity to dispense (base units)`}>
                    <input
                      type="number"
                      min="0"
                      max={i.quantity - i.dispensed}
                      value={quantities[i.id] ?? ''}
                      onChange={(e) => {
                        setQuantities({ ...quantities, [i.id]: e.target.value });
                        setOperationId(crypto.randomUUID());
                      }}
                    />
                  </Field>
                  <p className="small">
                    Available non-expired stock:{' '}
                    <strong>{m?.available ?? 'Check catalogue'}</strong>
                  </p>
                  <div className="health-batch-pills">
                    {m?.batches.map((b) => (
                      <span className="health-batch-pill" key={b.id}>
                        Batch {b.batch_number} · Expiry {b.expiry_date ?? 'Not recorded'} ·{' '}
                        {b.quantity_remaining} units{' '}
                        {b.expiry_date && b.expiry_date < new Date().toISOString().slice(0, 10)
                          ? '· EXPIRED — blocked'
                          : ''}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          <Button disabled={busy || !reviewed} onClick={() => act('dispense')}>
            <PackageCheck size={16} /> Confirm dispensing
          </Button>
        </section>
      )}
      {error && <ErrorBlock message={error} />}
      {dispensing.length > 0 && (
        <section className="health-section-card tone-ocean">
          <h2>Dispensing history</h2>
          <ul className="health-dispense-log">
            {dispensing.map((d) => (
              <li key={d.id}>
                <CheckCircle2 size={14} />
                <span>
                  {new Date(d.dispensed_at).toLocaleString()} · Staff {d.dispensed_by} ·{' '}
                  <code>{d.id.slice(0, 8)}</code>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function PatientReports() {
  const { api } = useApp();
  const [patientId, setPatientId] = useState('');
  const [from, setFrom] = useState(new Date().toISOString().slice(0, 10));
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const data = useAsync(
    () =>
      api.request<Record<string, number>>(
        `/api/healthcare/reports?${new URLSearchParams({ ...(patientId ? { patientId } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) })}`,
      ),
    [patientId, from, to],
  );
  const reportMeta: Record<string, { label: string; tone: string }> = {
    registeredPatients: { label: 'Registered patients', tone: 'ocean' },
    consultations: { label: 'Consultations', tone: 'violet' },
    prescriptionsIssued: { label: 'Prescriptions issued', tone: 'emerald' },
    dispensed: { label: 'Fully dispensed prescriptions', tone: 'teal' },
    partial: { label: 'Partially dispensed prescriptions', tone: 'amber' },
    outstanding: { label: 'Outstanding prescriptions', tone: 'coral' },
  };
  return (
    <>
      <PageHeading
        eyebrow="Healthcare"
        title="Patient Reports"
        description="Clinical volume metrics across registrations, consultations and dispensing."
      />
      <section className="health-section-card tone-ocean">
        <PatientPicker value={patientId} onChange={setPatientId} />
        <div className="health-grid-2">
          <Field label="From date">
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To date">
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
        </div>
      </section>
      {data.error && <ErrorBlock message={data.error} />}
      <div className="health-cards">
        {Object.entries(data.data ?? {}).map(([key, count]) => {
          const meta = reportMeta[key] ?? { label: key, tone: 'ocean' };
          return (
            <div className={`health-card health-metric-card tone-${meta.tone}`} key={key}>
              <h3>{meta.label}</h3>
              <strong className="health-big-stat">{count}</strong>
            </div>
          );
        })}
      </div>
      <div className="health-actions">
        <Link className="button button-secondary" to="/consultations">
          Consultation history
        </Link>
        <Link className="button button-secondary" to="/prescriptions">
          Prescription history and status filters
        </Link>
      </div>
    </>
  );
}

function MedicineWarningEditor({ productId, initial }: { productId: string; initial: string }) {
  const { api } = useApp();
  const [warning, setWarning] = useState(initial);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="health-warning">
      <Field label="Medicine clinical warning (catalogue-wide professional note)">
        <textarea value={warning} onChange={(e) => setWarning(e.target.value)} />
      </Field>
      <Button
        variant="secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await api.request(`/api/healthcare/medicines/${productId}/warning`, 'PUT', { warning });
            setMessage('Medicine warning saved.');
          } catch (e) {
            setMessage(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        Save medicine warning
      </Button>
      <p role="status">{message}</p>
    </div>
  );
}
