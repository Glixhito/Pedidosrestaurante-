import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Pedido } from './pedido.entity';
import { EstadoPedido } from './pedido.enums';
import { Administrador } from '../../auth/entities/administrador.entity';

@Entity('historial_estado_pedido')
export class HistorialEstadoPedido {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  pedido_id: string;

  @Column({ type: 'enum', enum: EstadoPedido, nullable: true })
  estado_anterior: EstadoPedido | null;

  @Column({ type: 'enum', enum: EstadoPedido })
  estado_nuevo: EstadoPedido;

  @Column({ type: 'varchar', length: 255, nullable: true })
  razon_cambio: string;

  @Column({ type: 'uuid', nullable: true })
  admin_id: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  @ManyToOne(() => Pedido, (pedido) => pedido.historial, {
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'pedido_id' })
  pedido: Pedido;

  @ManyToOne(() => Administrador, {
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'admin_id' })
  admin: Administrador;
}