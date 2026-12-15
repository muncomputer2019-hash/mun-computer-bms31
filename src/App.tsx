/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { MunComputerApp } from '../frontend/App';
import { ServicesProvider } from '../frontend/services/servicesStore';

export default function App() {
  return (
    <ServicesProvider>
      <MunComputerApp />
    </ServicesProvider>
  );
}
