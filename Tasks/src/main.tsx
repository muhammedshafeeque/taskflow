import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { setProductName } from './brand'
import { setUploadLimits } from './lib/uploadLimits'
import { API_BASE } from './config'


/**
 * The product's name comes from the server (AUT-247), so it is loaded before the first render. A slow or missing
 * server never holds the app back for long: after a second the default name is used.
 */
async function loadProductName() {
  try {
    const res = await Promise.race([
      fetch(`${API_BASE}/auth/public-config`).then((r) => r.json() as Promise<{ data?: { productName?: string; uploadLimits?: { directMaxBytes: number; maxBytes: number } } }>),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
    ])
    setProductName(res?.data?.productName)
    // Upload limits too (AUT-254), so a server change needs no new build.
    setUploadLimits(res?.data?.uploadLimits)
  } catch {
    // The default name stays.
  }
}

void loadProductName().then(() => {
  createRoot(document.getElementById('root')!).render(

    <App />

  )
})
