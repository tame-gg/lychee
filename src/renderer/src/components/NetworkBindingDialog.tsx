import { useEffect, useState } from 'react'
import { useAppStore } from '../store/useAppStore'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from './ui/alert-dialog'

/** When connections can't be pinned to one network each, the system's routing decides where
 * they go, so the other networks may sit unused. Only worth saying once there's a second network. */
export function NetworkBindingDialog(): React.JSX.Element {
  const networkCount = useAppStore((store) => store.interfaces.length)
  const [supported, setSupported] = useState(true)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    window.lychee.deviceBindingSupported().then(setSupported, () => {})
  }, [])

  return (
    <AlertDialog
      open={!supported && !dismissed && networkCount > 1}
      onOpenChange={(open) => {
        if (!open) setDismissed(true)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Lychee may only use your default network</AlertDialogTitle>
          <AlertDialogDescription>
            Lychee couldn&apos;t tie its connections to individual networks on this system, so your
            system decides which network each one uses. The other networks may show no ping and may
            not add speed.
            {window.lychee.platform === 'linux' &&
              ' Tying a connection to a network needs Linux kernel 5.7 or newer, so updating your system fixes this.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction>Got it</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
