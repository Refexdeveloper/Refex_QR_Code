export function campaignKey(value) {
  return value === 'srinagar' ? 'srinagar' : 'pune';
}

export function campaignPaths(campaign) {
  if (campaignKey(campaign) === 'srinagar') {
    return {
      key: 'srinagar',
      label: 'Srinagar',
      airport: 'Srinagar Airport',
      form: '/srinagar-carnival',
      spin: '/srinagar-carnival/spin',
    };
  }
  return {
    key: 'pune',
    label: 'Pune',
    airport: 'Pune Airport',
    form: '/winter-carnival',
    spin: '/winter-carnival/spin',
  };
}
