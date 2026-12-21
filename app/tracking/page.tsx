'use client';

import { useEffect, useState } from 'react';
import { Layers, MapPin, Pencil, Plus, Power, PowerOff, Tag } from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Select,
  Label,
  Badge,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  ConfirmDialog,
  EmptyState,
  Spinner,
  PageHeader,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ClassRow {
  id: string;
  name: string;
  parentId: string | null;
  isActive: boolean;
  createdAt: string;
}

interface LocationRow {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: string;
}

/** The "Show inactive" tick box of a card. */
function ShowInactiveToggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm text-navy/60 select-none">
      <input
        type="checkbox"
        className="h-4 w-4 accent-electric"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      Show inactive
    </label>
  );
}

/** The ids of a class and every class under it, at any depth (a class cannot move under these). */
function classAndDescendants(all: ClassRow[], id: string): Set<string> {
  const out = new Set<string>([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of all) {
      if (c.parentId && out.has(c.parentId) && !out.has(c.id)) {
        out.add(c.id);
        grew = true;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Classes Card
// ---------------------------------------------------------------------------

function ClassesCard() {
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [loading, setLoading] = useState(true);

  // Add modal
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addParentId, setAddParentId] = useState('');
  const [addSaving, setAddSaving] = useState(false);

  // Deactivate confirm
  const [deactivateTarget, setDeactivateTarget] = useState<ClassRow | null>(null);
  const [deactivating, setDeactivating] = useState(false);

  // Edit modal (rename / move) and Make Active
  const [showInactive, setShowInactive] = useState(false);
  const [editTarget, setEditTarget] = useState<ClassRow | null>(null);
  const [editName, setEditName] = useState('');
  const [editParentId, setEditParentId] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);

  async function fetchClasses() {
    setLoading(true);
    try {
      // Inactive classes too: "Show inactive" lists them with Make Active, and a class under an
      // inactive parent still shows its parent's name.
      const data = await api.get<ClassRow[]>('/api/classes?includeInactive=true');
      setClasses(data);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load classes', 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchClasses();
  }, []);

  function openAddModal() {
    setAddName('');
    setAddParentId('');
    setAddOpen(true);
  }

  async function handleAdd() {
    if (!addName.trim()) {
      toast('Name is required', 'danger');
      return;
    }
    setAddSaving(true);
    try {
      await api.post('/api/classes', {
        name: addName.trim(),
        parentId: addParentId || null,
      });
      toast('Class created', 'success');
      setAddOpen(false);
      await fetchClasses();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create class', 'danger');
    } finally {
      setAddSaving(false);
    }
  }

  async function handleDeactivate() {
    if (!deactivateTarget) return;
    setDeactivating(true);
    try {
      await api.patch(`/api/classes/${deactivateTarget.id}`, {});
      toast(`"${deactivateTarget.name}" deactivated`, 'success');
      setDeactivateTarget(null);
      await fetchClasses();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to deactivate', 'danger');
    } finally {
      setDeactivating(false);
    }
  }

  function openEditModal(c: ClassRow) {
    setEditTarget(c);
    setEditName(c.name);
    setEditParentId(c.parentId ?? '');
  }

  async function handleEdit() {
    if (!editTarget) return;
    if (!editName.trim()) {
      toast('Name is required', 'danger');
      return;
    }
    setEditSaving(true);
    try {
      await api.put(`/api/classes/${editTarget.id}`, {
        name: editName.trim(),
        parentId: editParentId || null,
      });
      toast('Class saved', 'success');
      setEditTarget(null);
      await fetchClasses();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save class', 'danger');
    } finally {
      setEditSaving(false);
    }
  }

  async function handleMakeActive(c: ClassRow) {
    setActivatingId(c.id);
    try {
      await api.put(`/api/classes/${c.id}`, { isActive: true });
      toast(`"${c.name}" is active again`, 'success');
      await fetchClasses();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to make the class active', 'danger');
    } finally {
      setActivatingId(null);
    }
  }

  const activeClasses = classes.filter((c) => c.isActive);
  const shown = showInactive ? classes : activeClasses;
  // Where the class being edited may move: any active class except itself and those under it,
  // plus the parent it has now (even an inactive one, so keeping it is a choice).
  const editParents = editTarget
    ? (() => {
        const blocked = classAndDescendants(classes, editTarget.id);
        return classes.filter((c) => !blocked.has(c.id) && (c.isActive || c.id === editTarget.parentId));
      })()
    : [];

  const parentName = (id: string | null) =>
    id ? (classes.find((c) => c.id === id)?.name ?? null) : '-';

  return (
    <>
      <Card className="flex-1 min-w-0 p-6 flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-navy">
            <Layers className="h-5 w-5 text-electric" />
            <h2 className="text-lg font-bold">Classes</h2>
          </div>
          <div className="flex items-center gap-3">
            <ShowInactiveToggle checked={showInactive} onChange={setShowInactive} />
            <Button size="sm" onClick={openAddModal}>
              <Plus className="h-3.5 w-3.5" />
              Add Class
            </Button>
          </div>
        </div>

        {loading ? (
          <div className="py-8 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : shown.length === 0 && classes.length > 0 ? (
          <p className="py-4 text-sm text-navy/50">Every class is inactive. Tick Show inactive to see them.</p>
        ) : classes.length === 0 ? (
          <EmptyState
            icon={Layers}
            title="No classes yet"
            message="Add a class to tag transactions for reporting."
            action={
              <Button onClick={openAddModal}>
                <Plus className="h-4 w-4" /> Add Class
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Parent</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => (
                <Tr key={c.id}>
                  <Td className={c.isActive ? 'font-medium text-navy' : 'text-navy/50'}>{c.name}</Td>
                  <Td className="text-navy/60">
                    {parentName(c.parentId) ?? (
                      <span className="text-navy/40 italic">Unknown parent</span>
                    )}
                  </Td>
                  <Td>
                    <Badge tone={c.isActive ? 'success' : 'neutral'}>
                      {c.isActive ? 'Active' : 'Inactive'}
                    </Badge>
                  </Td>
                  <Td className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openEditModal(c)}
                        aria-label={`Edit ${c.name}`}
                        title="Rename or move this class"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                      {c.isActive ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-500 hover:bg-red-50"
                          onClick={() => setDeactivateTarget(c)}
                          title="Deactivate class"
                        >
                          <PowerOff className="h-3.5 w-3.5" />
                          Deactivate
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={activatingId === c.id}
                          onClick={() => handleMakeActive(c)}
                          aria-label={`Make ${c.name} active`}
                          title="Make this class active again"
                        >
                          <Power className="h-3.5 w-3.5" />
                          Make Active
                        </Button>
                      )}
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Add class modal */}
      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Class"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAddOpen(false)} disabled={addSaving}>
              Cancel
            </Button>
            <Button onClick={handleAdd} loading={addSaving}>
              Create Class
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div>
            <Label htmlFor="className">Name *</Label>
            <Input
              id="className"
              placeholder="e.g. Marketing"
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              autoFocus
            />
          </div>
          <div>
            <Label htmlFor="classParent">Parent Class (optional)</Label>
            <Select
              id="classParent"
              value={addParentId}
              onChange={(e) => setAddParentId(e.target.value)}
            >
              <option value="">-- None (top-level) --</option>
              {activeClasses.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-xs text-navy/50">
              A report filtered by the parent class includes its subclasses, and Profit &amp; Loss by Class
              shows a total for the parent.
            </p>
          </div>
        </div>
      </Modal>

      {/* Edit class modal: rename, or move under another class */}
      <Modal
        open={!!editTarget}
        onClose={() => setEditTarget(null)}
        title={editTarget ? `Edit Class: ${editTarget.name}` : 'Edit Class'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditTarget(null)} disabled={editSaving}>
              Cancel
            </Button>
            <Button onClick={handleEdit} loading={editSaving}>
              Save
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div>
            <Label htmlFor="editClassName">Name *</Label>
            <Input
              id="editClassName"
              maxLength={255}
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              autoFocus
            />
            <p className="mt-1 text-xs text-navy/50">
              Transactions already tagged with this class show the new name.
            </p>
          </div>
          <div>
            <Label htmlFor="editClassParent">Parent Class</Label>
            <Select
              id="editClassParent"
              value={editParentId}
              onChange={(e) => setEditParentId(e.target.value)}
            >
              <option value="">-- None (top-level) --</option>
              {editParents.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.isActive ? c.name : `${c.name} (inactive)`}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </Modal>

      {/* Deactivate confirm modal */}
      <ConfirmDialog
        open={!!deactivateTarget}
        title="Deactivate Class"
        message={
          <>
            Are you sure you want to deactivate{' '}
            <strong className="text-navy">{deactivateTarget?.name}</strong>? It will no longer
            appear in active lists but historical transactions will be preserved. You can make it
            active again under Show inactive.
          </>
        }
        confirmLabel="Yes, Deactivate"
        tone="danger"
        loading={deactivating}
        onConfirm={handleDeactivate}
        onClose={() => setDeactivateTarget(null)}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Locations Card
// ---------------------------------------------------------------------------

function LocationsCard() {
  const [locations, setLocations] = useState<LocationRow[]>([]);
  const [loading, setLoading] = useState(true);

  // Add modal
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addSaving, setAddSaving] = useState(false);

  // Deactivate confirm
  const [deactivateTarget, setDeactivateTarget] = useState<LocationRow | null>(null);
  const [deactivating, setDeactivating] = useState(false);

  // Rename modal and Make Active
  const [showInactive, setShowInactive] = useState(false);
  const [editTarget, setEditTarget] = useState<LocationRow | null>(null);
  const [editName, setEditName] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);

  async function fetchLocations() {
    setLoading(true);
    try {
      // Inactive locations too: "Show inactive" lists them with Make Active.
      const data = await api.get<LocationRow[]>('/api/locations?includeInactive=true');
      setLocations(data);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load locations', 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchLocations();
  }, []);

  function openAddModal() {
    setAddName('');
    setAddOpen(true);
  }

  async function handleAdd() {
    if (!addName.trim()) {
      toast('Name is required', 'danger');
      return;
    }
    setAddSaving(true);
    try {
      await api.post('/api/locations', { name: addName.trim() });
      toast('Location created', 'success');
      setAddOpen(false);
      await fetchLocations();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create location', 'danger');
    } finally {
      setAddSaving(false);
    }
  }

  async function handleDeactivate() {
    if (!deactivateTarget) return;
    setDeactivating(true);
    try {
      await api.patch(`/api/locations/${deactivateTarget.id}`, {});
      toast(`"${deactivateTarget.name}" deactivated`, 'success');
      setDeactivateTarget(null);
      await fetchLocations();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to deactivate', 'danger');
    } finally {
      setDeactivating(false);
    }
  }

  function openEditModal(loc: LocationRow) {
    setEditTarget(loc);
    setEditName(loc.name);
  }

  async function handleEdit() {
    if (!editTarget) return;
    if (!editName.trim()) {
      toast('Name is required', 'danger');
      return;
    }
    setEditSaving(true);
    try {
      await api.put(`/api/locations/${editTarget.id}`, { name: editName.trim() });
      toast('Location saved', 'success');
      setEditTarget(null);
      await fetchLocations();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save location', 'danger');
    } finally {
      setEditSaving(false);
    }
  }

  async function handleMakeActive(loc: LocationRow) {
    setActivatingId(loc.id);
    try {
      await api.put(`/api/locations/${loc.id}`, { isActive: true });
      toast(`"${loc.name}" is active again`, 'success');
      await fetchLocations();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to make the location active', 'danger');
    } finally {
      setActivatingId(null);
    }
  }

  const shown = showInactive ? locations : locations.filter((l) => l.isActive);

  return (
    <>
      <Card className="flex-1 min-w-0 p-6 flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-navy">
            <MapPin className="h-5 w-5 text-electric" />
            <h2 className="text-lg font-bold">Locations</h2>
          </div>
          <div className="flex items-center gap-3">
            <ShowInactiveToggle checked={showInactive} onChange={setShowInactive} />
            <Button size="sm" onClick={openAddModal}>
              <Plus className="h-3.5 w-3.5" />
              Add Location
            </Button>
          </div>
        </div>

        {loading ? (
          <div className="py-8 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : shown.length === 0 && locations.length > 0 ? (
          <p className="py-4 text-sm text-navy/50">Every location is inactive. Tick Show inactive to see them.</p>
        ) : locations.length === 0 ? (
          <EmptyState
            icon={MapPin}
            title="No locations yet"
            message="Add a location to tag transactions for reporting."
            action={
              <Button onClick={openAddModal}>
                <Plus className="h-4 w-4" /> Add Location
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {shown.map((loc) => (
                <Tr key={loc.id}>
                  <Td className={loc.isActive ? 'font-medium text-navy' : 'text-navy/50'}>{loc.name}</Td>
                  <Td>
                    <Badge tone={loc.isActive ? 'success' : 'neutral'}>
                      {loc.isActive ? 'Active' : 'Inactive'}
                    </Badge>
                  </Td>
                  <Td className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openEditModal(loc)}
                        aria-label={`Edit ${loc.name}`}
                        title="Rename this location"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                      {loc.isActive ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-500 hover:bg-red-50"
                          onClick={() => setDeactivateTarget(loc)}
                          title="Deactivate location"
                        >
                          <PowerOff className="h-3.5 w-3.5" />
                          Deactivate
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={activatingId === loc.id}
                          onClick={() => handleMakeActive(loc)}
                          aria-label={`Make ${loc.name} active`}
                          title="Make this location active again"
                        >
                          <Power className="h-3.5 w-3.5" />
                          Make Active
                        </Button>
                      )}
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Add location modal */}
      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Location"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAddOpen(false)} disabled={addSaving}>
              Cancel
            </Button>
            <Button onClick={handleAdd} loading={addSaving}>
              Create Location
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div>
            <Label htmlFor="locationName">Name *</Label>
            <Input
              id="locationName"
              placeholder="e.g. HQ, East Office"
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              autoFocus
            />
          </div>
        </div>
      </Modal>

      {/* Rename location modal */}
      <Modal
        open={!!editTarget}
        onClose={() => setEditTarget(null)}
        title={editTarget ? `Edit Location: ${editTarget.name}` : 'Edit Location'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditTarget(null)} disabled={editSaving}>
              Cancel
            </Button>
            <Button onClick={handleEdit} loading={editSaving}>
              Save
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div>
            <Label htmlFor="editLocationName">Name *</Label>
            <Input
              id="editLocationName"
              maxLength={255}
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              autoFocus
            />
          </div>
        </div>
      </Modal>

      {/* Deactivate confirm modal */}
      <ConfirmDialog
        open={!!deactivateTarget}
        title="Deactivate Location"
        message={
          <>
            Are you sure you want to deactivate{' '}
            <strong className="text-navy">{deactivateTarget?.name}</strong>? It will no longer
            appear in active lists but historical transactions will be preserved. You can make it
            active again under Show inactive.
          </>
        }
        confirmLabel="Yes, Deactivate"
        tone="danger"
        loading={deactivating}
        onConfirm={handleDeactivate}
        onClose={() => setDeactivateTarget(null)}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function TrackingPage() {
  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Tracking Dimensions" icon={Tag} />

      <p className="text-navy/60 text-sm mb-6 max-w-2xl">
        Classes and Locations let you tag transactions for multi-dimensional reporting — similar to
        QuickBooks class and location tracking. They do not affect the GL balances.
      </p>

      <div className="flex flex-col lg:flex-row gap-6 items-start">
        <ClassesCard />
        <LocationsCard />
      </div>
    </main>
  );
}
