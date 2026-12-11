import PropTypes from 'prop-types';

import Stack from '@mui/material/Stack';
import Button from '@mui/material/Button';
import Select from '@mui/material/Select';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import InputLabel from '@mui/material/InputLabel';
import FormControl from '@mui/material/FormControl';

import { getFilterFields, getDefaultOperator, getOperatorsForField } from './filter-config';

// ----------------------------------------------------------------------

export default function WinterCampaignFilterBar({ list, filter, onFilterChange, onApply, onClear }) {
  const fields = getFilterFields(list);
  const operators = getOperatorsForField(filter.field, fields);
  const isDateField = fields.find((item) => item.id === filter.field)?.type === 'date';
  const hasActiveFilter = Boolean(filter.field || filter.value);

  const handleFieldChange = (field) => {
    onFilterChange({
      field,
      operator: getDefaultOperator(field, fields),
      value: '',
    });
  };

  return (
    <Stack
      direction={{ xs: 'column', md: 'row' }}
      spacing={1.5}
      alignItems={{ xs: 'stretch', md: 'center' }}
      sx={{ p: { xs: 1.5, sm: 2 }, borderBottom: (theme) => `dashed 1px ${theme.palette.divider}` }}
    >
      <FormControl size="small" sx={{ minWidth: { xs: '100%', md: 160 } }}>
        <InputLabel>Column</InputLabel>
        <Select label="Column" value={filter.field} onChange={(event) => handleFieldChange(event.target.value)}>
          <MenuItem value="">
            <em>Select column</em>
          </MenuItem>
          {fields.map((field) => (
            <MenuItem key={field.id} value={field.id}>
              {field.label}
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      <FormControl size="small" sx={{ minWidth: { xs: '100%', md: 150 } }} disabled={!filter.field}>
        <InputLabel>Operator</InputLabel>
        <Select
          label="Operator"
          value={filter.operator}
          onChange={(event) => onFilterChange({ ...filter, operator: event.target.value })}
        >
          {operators.map((operator) => (
            <MenuItem key={operator.id} value={operator.id}>
              {operator.label}
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      <TextField
        size="small"
        label="Query"
        placeholder={isDateField ? 'YYYY-MM-DD' : 'Enter filter value'}
        value={filter.value}
        onChange={(event) => onFilterChange({ ...filter, value: event.target.value })}
        disabled={!filter.field}
        type={isDateField ? 'date' : 'text'}
        InputLabelProps={isDateField ? { shrink: true } : undefined}
        sx={{ minWidth: { xs: '100%', md: 240 }, flex: 1 }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onApply();
          }
        }}
      />

      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ width: { xs: '100%', md: 'auto' } }}>
        <Button
          variant="contained"
          onClick={onApply}
          disabled={!filter.field || !String(filter.value).trim()}
          sx={{ width: { xs: '100%', md: 'auto' } }}
        >
          Apply
        </Button>
        <Button
          variant="outlined"
          onClick={onClear}
          disabled={!hasActiveFilter}
          sx={{ width: { xs: '100%', md: 'auto' } }}
        >
          Clear
        </Button>
      </Stack>
    </Stack>
  );
}

WinterCampaignFilterBar.propTypes = {
  list: PropTypes.string,
  filter: PropTypes.shape({
    field: PropTypes.string,
    operator: PropTypes.string,
    value: PropTypes.string,
  }),
  onFilterChange: PropTypes.func,
  onApply: PropTypes.func,
  onClear: PropTypes.func,
};
