import PropTypes from 'prop-types';
import { Helmet } from 'react-helmet-async';

import { WinterCampaignView } from 'src/sections/winter-campaign';

// ----------------------------------------------------------------------

export default function WinterCampaignPage({ campaign = 'pune' }) {
  const title = campaign === 'srinagar' ? 'Srinagar Airport Winter Carnival' : 'Refex Winter Carnival';
  return (
    <>
      <Helmet>
        <title> {title} </title>
      </Helmet>

      <WinterCampaignView campaign={campaign} />
    </>
  );
}

WinterCampaignPage.propTypes = {
  campaign: PropTypes.string,
};
