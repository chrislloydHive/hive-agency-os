import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  find: vi.fn(), listBatches: vi.fn(), getContext: vi.fn(),
  getBatch: vi.fn(), ensure: vi.fn(), deliver: vi.fn(),
  writeError: vi.fn(), send: vi.fn(),
}));
vi.mock('@/lib/airtable', () => ({ getProjectsBase: () => () => ({ find: mocks.find }) }));
vi.mock('@/lib/airtable/deliveryWriteBack', () => ({ CREATIVE_REVIEW_ASSET_STATUS_TABLE: 'CRAS' }));
vi.mock('@/lib/airtable/reviewAssetDelivery', () => ({ updateAssetStatusDeliveryError: mocks.writeError }));
vi.mock('@/lib/airtable/reviewAssetStatus', () => ({ DELIVERY_BATCH_ID_FIELD: 'Delivery Batch ID' }));
vi.mock('@/lib/delivery/deliverApprovedCras', () => ({ deliverApprovedCras: mocks.deliver }));
vi.mock('@/lib/delivery/ensurePartnerDeliverySetup', () => ({ ensurePartnerDeliverySetup: mocks.ensure }));
vi.mock('@/lib/airtable/partnerDeliveryBatches', () => ({ getBatchDetails: mocks.getBatch, getDeliveryContextByProjectId: mocks.getContext, listBatchesByProjectId: mocks.listBatches }));
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: mocks.send } }));
import { triggerPartnerDeliveryForCras } from '@/lib/delivery/triggerPartnerDeliveryForCras';

describe('approval-triggered partner batch setup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.find.mockImplementation(async (id: string) => id === 'recProject' ? { fields: { 'Project Name (Job #)': '323CAR Holiday' } } : { fields: { Project: ['recProject'] } });
    mocks.listBatches.mockResolvedValue([]);
    mocks.getContext.mockResolvedValue(null);
    mocks.deliver.mockResolvedValue({ ok: true, requestId: 'test', result: 'delivered' });
  });
  it('provisions the missing batch at approval and delivers to it', async () => {
    mocks.ensure.mockResolvedValue({ status: 'created', batchRecordId: 'recNewBatch' });
    expect(await triggerPartnerDeliveryForCras({ crasRecordId: 'recAsset', execute: true })).toMatchObject({ ok: true, result: 'delivered' });
    expect(mocks.ensure).toHaveBeenCalledWith({ projectId: 'recProject', projectName: '323CAR Holiday' });
    expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ crasRecordId: 'recAsset', batchRecordId: 'recNewBatch' }));
  });
  it('uses an existing batch without provisioning another', async () => {
    mocks.listBatches.mockResolvedValue([{ batchRecordId: 'recExisting', batchId: '323CAR Holiday - Brkthru' }]);
    expect(await triggerPartnerDeliveryForCras({ crasRecordId: 'recAsset', execute: true })).toMatchObject({ ok: true });
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ batchRecordId: 'recExisting' }));
  });
  it('forwards request identity to approved delivery', async () => {
    mocks.listBatches.mockResolvedValue([{ batchRecordId: 'recExisting', batchId: '323CAR Holiday - Brkthru' }]);
    await triggerPartnerDeliveryForCras({ crasRecordId: 'recAsset', execute: true, oidcToken: 'mock-identity' });
    expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ oidcToken: 'mock-identity' }));
  });
  it('does not deliver when setup cannot resolve a batch', async () => {
    mocks.ensure.mockResolvedValue({ status: 'error', error: 'unavailable' });
    expect(await triggerPartnerDeliveryForCras({ crasRecordId: 'recAsset', execute: true })).toMatchObject({ ok: false, statusCode: 422 });
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.writeError).toHaveBeenCalled();
  });
});
