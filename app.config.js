// When building the Exact3 iOS app (eas.json `exact` / `exact-store` profiles),
// omit the legacy Expo widget extension target so EAS only resolves signing
// credentials for the main `app.ide.lexy` app target that Exact3 packages.
module.exports = ({ config }) => {
  if (process.env.EXACT_BUILD !== '1') {
    return config;
  }
  const plugins = (config.plugins ?? []).filter(
    (p) => (Array.isArray(p) ? p[0] : p) !== 'expo-widgets',
  );
  const { appExtensions: _ignored, ...restIos } =
    config.extra?.eas?.build?.experimental?.ios ?? {};
  return {
    ...config,
    plugins,
    extra: {
      ...config.extra,
      eas: {
        ...config.extra?.eas,
        build: {
          ...config.extra?.eas?.build,
          experimental: {
            ...config.extra?.eas?.build?.experimental,
            ios: restIos,
          },
        },
      },
    },
  };
};
