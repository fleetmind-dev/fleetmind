import { connect } from 'node:net'

/**
 * True when a process answers on this Unix socket. A socket file left by a process that died
 * refuses the connection, so a crash never makes a later start think it is still running.
 */
export function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}
