export const TEXT_OPERATORS = [
  { id: 'contains', label: 'Contains' },
  { id: 'equals', label: 'Equals' },
  { id: 'not_equals', label: 'Not equals' },
  { id: 'starts_with', label: 'Starts with' },
  { id: 'ends_with', label: 'Ends with' },
];

export const DATE_OPERATORS = [
  { id: 'equals', label: 'On' },
  { id: 'after', label: 'After' },
  { id: 'before', label: 'Before' },
];

const ENTRY_FIELDS = [
  { id: 'name', label: 'Name', type: 'text' },
  { id: 'email', label: 'Email', type: 'text' },
  { id: 'phone', label: 'Phone', type: 'text' },
  { id: 'outlet', label: 'Outlet', type: 'text' },
  { id: 'invoice_value', label: 'Invoice value', type: 'text' },
  { id: 'prize', label: 'Prize', type: 'text' },
  { id: 'created_at', label: 'Submitted', type: 'date' },
];

const WINNER_FIELDS = [
  { id: 'name', label: 'Name', type: 'text' },
  { id: 'email', label: 'Email', type: 'text' },
  { id: 'phone', label: 'Phone', type: 'text' },
  { id: 'outlet', label: 'Outlet', type: 'text' },
  { id: 'invoice_value', label: 'Invoice value', type: 'text' },
  { id: 'prize', label: 'Prize', type: 'text' },
  { id: 'spun_at', label: 'Won', type: 'date' },
];

export const EMPTY_FILTER = {
  field: '',
  operator: 'contains',
  value: '',
};

export function getFilterFields(list) {
  return list === 'winners' ? WINNER_FIELDS : ENTRY_FIELDS;
}

export function getOperatorsForField(fieldId, fields) {
  const field = fields.find((item) => item.id === fieldId);
  if (field?.type === 'date') return DATE_OPERATORS;
  return TEXT_OPERATORS;
}

export function getDefaultOperator(fieldId, fields) {
  return getOperatorsForField(fieldId, fields)[0]?.id || 'contains';
}
