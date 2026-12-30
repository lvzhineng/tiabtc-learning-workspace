import { requestJson } from '@/api/http';
import type {
  SimClosePositionPayload,
  SimDeleteRecordResponse,
  SimModifyOrderPayload,
  SimModifyPositionPayload,
  SimOrderMutationResponse,
  SimPlaceOrderPayload,
  SimPlaceOrderResponse,
  SimPositionMutationResponse,
  SimSavedRecord,
  SimSaveRecordPayload,
  SimSaveRecordResponse,
  SimSettleEvent,
  SimSettleResponse,
  SimSettingsResponse,
  SimStateEnvelope,
  SimStateResponse,
  SimUpdateRecordPayload,
  SimUpdateRecordResponse,
  SimUpdateSettingsPayload,
} from '@/features/sim-trading/sim-types';

const SIM_API_BASE = '/api/sim-trading';

export function fetchSimState(signal?: AbortSignal): Promise<SimStateResponse> {
  return requestJson<SimStateResponse>(`${SIM_API_BASE}/state`, { signal });
}

export function updateSimSettings(
  payload: SimUpdateSettingsPayload
): Promise<SimSettingsResponse> {
  return requestJson<SimSettingsResponse>(`${SIM_API_BASE}/settings`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function placeSimOrder(
  payload: SimPlaceOrderPayload
): Promise<SimPlaceOrderResponse> {
  return requestJson<SimPlaceOrderResponse>(`${SIM_API_BASE}/orders`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function modifySimOrder(
  orderId: string,
  payload: SimModifyOrderPayload
): Promise<SimOrderMutationResponse> {
  return requestJson<SimOrderMutationResponse>(
    `${SIM_API_BASE}/orders/${encodeURIComponent(orderId)}/modify`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

export function cancelSimOrder(orderId: string): Promise<SimStateEnvelope> {
  return requestJson<SimStateEnvelope>(
    `${SIM_API_BASE}/orders/${encodeURIComponent(orderId)}/cancel`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  );
}

export function modifySimPosition(
  positionId: string,
  payload: SimModifyPositionPayload
): Promise<SimPositionMutationResponse> {
  return requestJson<SimPositionMutationResponse>(
    `${SIM_API_BASE}/positions/${encodeURIComponent(positionId)}/modify`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

export function closeSimPosition(
  positionId: string,
  payload: SimClosePositionPayload
): Promise<SimPositionMutationResponse> {
  return requestJson<SimPositionMutationResponse>(
    `${SIM_API_BASE}/positions/${encodeURIComponent(positionId)}/close`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

export function settleSimEvents(
  events: SimSettleEvent[]
): Promise<SimSettleResponse> {
  return requestJson<SimSettleResponse>(`${SIM_API_BASE}/settle`, {
    method: 'POST',
    body: JSON.stringify({ events }),
  });
}

export function saveSimRecord(
  payload: SimSaveRecordPayload
): Promise<SimSaveRecordResponse> {
  return requestJson<SimSaveRecordResponse>(`${SIM_API_BASE}/records`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchSimRecord(
  recordId: string,
  signal?: AbortSignal
): Promise<SimSavedRecord> {
  return requestJson<SimSavedRecord>(
    `${SIM_API_BASE}/records/${encodeURIComponent(recordId)}`,
    { signal }
  );
}

export function updateSimRecord(
  recordId: string,
  payload: SimUpdateRecordPayload
): Promise<SimUpdateRecordResponse> {
  return requestJson<SimUpdateRecordResponse>(
    `${SIM_API_BASE}/records/${encodeURIComponent(recordId)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    }
  );
}

export function deleteSimRecord(
  recordId: string
): Promise<SimDeleteRecordResponse> {
  return requestJson<SimDeleteRecordResponse>(
    `${SIM_API_BASE}/records/${encodeURIComponent(recordId)}`,
    {
      method: 'DELETE',
    }
  );
}

export function resetSimAccount(): Promise<SimStateEnvelope> {
  return requestJson<SimStateEnvelope>(`${SIM_API_BASE}/reset`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}
