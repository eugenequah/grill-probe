# Probe

Web app for the Flamingo "BBQ ProbeE" wireless meat thermometer (Grill Probe app replacement).
Open in Chrome on Android, tap Connect probe. Add to home screen to install.

Protocol: service 0xFB00, characteristic 0xFB02 notifies; bytes 2-3 meat, 4-5 oven (uint16 LE), temp C = raw/10 - 40.
Cook history stays on the phone (export/import JSON).
