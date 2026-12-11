import PropTypes from 'prop-types';
import { Helmet } from 'react-helmet-async';

import { WinterSpinView } from 'src/sections/winter-spin';

// ----------------------------------------------------------------------

export default function WinterSpinPage({ campaign = 'pune' }) {
  const title = campaign === 'srinagar' ? 'Srinagar Airport Winter Carnival' : 'Refex Winter Carnival';
  return (
    <>
      <Helmet>
        <title> {title} | Spin the Wheel </title>
      </Helmet>

      <WinterSpinView campaign={campaign} />
    </>
  );
}

WinterSpinPage.propTypes = {
  campaign: PropTypes.string,
};
