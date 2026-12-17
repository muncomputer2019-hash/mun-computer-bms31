/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { MunComputerApp } from '../frontend/App';
import { ScreenBrightnessOverlay } from '../frontend/components/ScreenBrightnessControl';
import { ServicesProvider } from '../frontend/services/servicesStore';

export default function App() {
  return (
    <ServicesProvider>
      <MunComputerApp />
      <ScreenBrightnessOverlay />
    </ServicesProvider>
  );
}
