'use strict';

const { getStream } = require('../scraper');

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

module.exports = {
  id: 'seirsanduk',
  name: 'Seirsanduk',
  priority: 1,

  async resolve(channel) {
    if (!channel || !channel.id) {
      throw new Error('Missing channel ID.');
    }

    const url = await getStream(channel.id);

    if (!url) {
      return null;
    }

    return {
      url,
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://www.seirsanduk.us/'
      }
    };
  }
};
