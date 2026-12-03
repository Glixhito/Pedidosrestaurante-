import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Pedido, EstadoPedido } from './entities/pedido.entity';
import { DetallePedido } from './entities/detalle-pedido.entity';
import { HistorialEstadoPedido } from './entities/historial-estado-pedido.entity';
import { Producto, EstadoProducto } from '../producto/entities/producto.entity';
import { ProductoPorcion } from '../producto/entities/producto-porcion.entity';
import { EstadoCategoria } from '../categoria/entities/categoria.entity';
import { ZonaDomicilio } from '../zona-domicilio/entities/zona-domicilio.entity';
import { PagoQR, TipoPagoQR, EstadoPagoQR } from '../pago/entities/pago-qr.entity';
import { PagoQRService } from '../pago/services/pago-qr.service';
import { randomUUID } from 'crypto';

const TRANSICIONES_VALIDAS: Record<EstadoPedido, EstadoPedido[]> = {
  [EstadoPedido.PENDIENTE]: [EstadoPedido.CONFIRMADO, EstadoPedido.RECHAZADO],
  [EstadoPedido.CONFIRMADO]: [EstadoPedido.PREPARANDO, EstadoPedido.RECHAZADO],
  [EstadoPedido.PREPARANDO]: [EstadoPedido.LISTO],
  [EstadoPedido.LISTO]: [EstadoPedido.EN_CAMINO, EstadoPedido.ENTREGADO],
  [EstadoPedido.EN_CAMINO]: [EstadoPedido.ENTREGADO],
  [EstadoPedido.ENTREGADO]: [],
  [EstadoPedido.RECHAZADO]: [],
};

@Injectable()
export class PedidoService {
  constructor(
    @InjectRepository(Pedido)
    private pedidoRepository: Repository<Pedido>,
    @InjectRepository(Producto)
    private productoRepository: Repository<Producto>,
    @InjectRepository(ProductoPorcion)
    private porcionRepository: Repository<ProductoPorcion>,
    @InjectRepository(ZonaDomicilio)
    private zonaRepository: Repository<ZonaDomicilio>,
    @InjectRepository(PagoQR)
    private pagoQRRepository: Repository<PagoQR>,
    private pagoQRService: PagoQRService,
    private dataSource: DataSource,
  ) {}

  private async obtenerEntidadPedido(
    idOFigura: string,
    restaurante_id: string,
  ): Promise<Pedido> {
    const esUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        idOFigura,
      );

    const whereCondition: any = { restaurante_id };
    if (esUuid) {
      whereCondition.id = idOFigura;
    } else {
      const numeroPedido = Number(idOFigura);
      if (Number.isNaN(numeroPedido)) {
        throw new NotFoundException('Pedido no encontrado');
      }
      whereCondition.numero_pedido = numeroPedido;
    }

    const pedido = await this.pedidoRepository.findOne({
      where: whereCondition,
      relations: [
        'cliente',
        'detalles',
        'detalles.producto',
        'detalles.productoPorcion',
        'zona',
        'pagos_qr',
      ],
    });

    if (!pedido) {
      throw new NotFoundException('Pedido no encontrado');
    }

    return pedido;
  }

  async obtenerPorId(idOFigura: string, restaurante_id: string): Promise<any> {
    const pedido = await this.obtenerEntidadPedido(idOFigura, restaurante_id);

    return {
      ...pedido,
      pago_qr: pedido.pago_qr,
      zona_nombre: pedido.zona?.nombre || 'Pago al repartidor',
      monto: pedido.total,
      total_pagado: pedido.total,
    };
  }

  async obtenerPorRestaurante(restaurante_id: string, estado?: string) {
    const whereCondition: any = { restaurante_id };

    if (estado && estado !== 'TODOS' && estado !== 'Todos') {
      whereCondition.estado = estado;
    }

    return await this.pedidoRepository.find({
      where: whereCondition,
      relations: [
        'cliente',
        'detalles',
        'detalles.producto',
        'detalles.productoPorcion',
        'zona',
        'pagos_qr',
      ],
      order: { created_at: 'DESC' },
    });
  }

  async obtenerColaCocinaFifo(restaurante_id: string) {
    const filas = await this.pedidoRepository.query(
      `SELECT
        pedido_id,
        restaurante_id,
        numero_pedido,
        estado,
        cliente,
        telefono,
        instrucciones,
        hora_ingreso,
        minutos_espera
      FROM public.vw_cola_cocina_fifo
      WHERE restaurante_id = $1`,
      [restaurante_id],
    );

    return filas.map((fila: any) => ({
      ...fila,
      numero_pedido: Number(fila.numero_pedido),
      minutos_espera: Number(Number(fila.minutos_espera || 0).toFixed(1)),
    }));
  }

  async cambiarEstado(
    id: string,
    restaurante_id: string,
    nuevoEstado: string,
    razonCambio?: string,
    adminId?: string,
  ) {
    const estadoDestino = nuevoEstado as EstadoPedido;
    if (!Object.values(EstadoPedido).includes(estadoDestino)) {
      throw new BadRequestException(`Estado de pedido inválido: ${nuevoEstado}`);
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const pedido = await queryRunner.manager.findOne(Pedido, {
        where: { id, restaurante_id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!pedido) {
        throw new NotFoundException('Pedido no encontrado');
      }

      const estadoActual = pedido.estado;
      const permitidos = TRANSICIONES_VALIDAS[estadoActual] || [];

      if (!permitidos.includes(estadoDestino)) {
        throw new BadRequestException(
          `Transición no permitida: ${estadoActual} → ${estadoDestino}`,
        );
      }

      // Compuerta 1: Pago digital verificado antes de CONFIRMADO
      if (
        estadoDestino === EstadoPedido.CONFIRMADO &&
        (pedido.metodo_pago === TipoPagoQR.NEQUI ||
          pedido.metodo_pago === TipoPagoQR.BRE_B)
      ) {
        const pagoPagado = await queryRunner.manager.findOne(PagoQR, {
          where: {
            pedido_id: pedido.id,
            restaurante_id,
            estado: EstadoPagoQR.PAGADO,
          },
        });

        if (!pagoPagado && !pedido.pago_verificado) {
          throw new BadRequestException(
            'No se puede confirmar un pedido digital sin un pago QR en estado PAGADO',
          );
        }
        pedido.pago_verificado = true;
      }

      // Compuerta 2: Pago en efectivo recibido antes de ENTREGADO
      if (
        estadoDestino === EstadoPedido.ENTREGADO &&
        pedido.metodo_pago === TipoPagoQR.EFECTIVO &&
        !pedido.pago_efectivo_recibido
      ) {
        throw new BadRequestException(
          'Debe confirmar la recepción del pago en efectivo antes de marcar el pedido como ENTREGADO',
        );
      }

      if (estadoDestino === EstadoPedido.RECHAZADO && razonCambio) {
        pedido.razon_rechazo = razonCambio;
      }

      pedido.estado = estadoDestino;
      const actualizado = await queryRunner.manager.save(pedido);

      const historial = queryRunner.manager.create(HistorialEstadoPedido, {
        pedido_id: pedido.id,
        estado_anterior: estadoActual,
        estado_nuevo: estadoDestino,
        razon_cambio: razonCambio || null,
        admin_id: adminId || null,
      } as any);
      await queryRunner.manager.save(historial);

      await queryRunner.commitTransaction();
      return actualizado;
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async confirmarPagoEfectivo(id: string, restaurante_id: string) {
    const pedido = await this.obtenerEntidadPedido(id, restaurante_id);
    if (pedido.metodo_pago !== TipoPagoQR.EFECTIVO) {
      throw new BadRequestException(
        'Este pedido no corresponde a pago en efectivo',
      );
    }
    pedido.pago_efectivo_recibido = true;
    return await this.pedidoRepository.save(pedido);
  }

  async crearPedido(
    restaurante_id: string,
    cliente_id: string,
    dto: any,
    ip: string,
    userAgent: string,
  ): Promise<any> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 1. Validar zona de domicilio si fue enviada
      let tarifa_domicilio = 0;
      let zonaDomicilioId: string | null = null;
      const zonaIdDto = dto.entrega?.zona_domicilio_id || dto.zona_domicilio_id;

      if (zonaIdDto) {
        const zona = await queryRunner.manager.findOne(ZonaDomicilio, {
          where: { id: zonaIdDto, restaurante_id, activa: true },
        });
        if (!zona) {
          throw new BadRequestException(
            'La zona de domicilio seleccionada no es válida o está inactiva',
          );
        }
        zonaDomicilioId = zona.id;
        tarifa_domicilio = Number(zona.tarifa) || 0;
      }

      // 2. Gestión de cliente aislada por restaurante_id
      let clienteFinalId = cliente_id;
      if (dto.cliente?.nombre && dto.cliente?.telefono) {
        const clientesExistentes = await queryRunner.manager.query(
          `SELECT id FROM "cliente" WHERE telefono = $1 AND restaurante_id = $2 LIMIT 1`,
          [dto.cliente.telefono, restaurante_id],
        );

        if (clientesExistentes.length > 0) {
          clienteFinalId = clientesExistentes[0].id;
        } else {
          const newClientId = randomUUID();
          await queryRunner.manager.query(
            `INSERT INTO "cliente" ("id", "nombre", "telefono", "restaurante_id") VALUES ($1, $2, $3, $4)`,
            [newClientId, dto.cliente.nombre, dto.cliente.telefono, restaurante_id],
          );
          clienteFinalId = newClientId;
        }
      }

      // 3. Validar ítems del carrito (porciones excluyentes y adiciones verificadas)
      let subtotal = 0;
      const itemsCalculados: any[] = [];
      const itemsCarrito = dto.carrito || [];

      if (itemsCarrito.length === 0) {
        throw new BadRequestException('El carrito no puede estar vacío');
      }

      for (const item of itemsCarrito) {
        const cantidad = Number(item.cantidad);
        if (!Number.isInteger(cantidad) || cantidad <= 0) {
          throw new BadRequestException('La cantidad del producto debe ser mayor a 0');
        }

        const producto = await queryRunner.manager.findOne(Producto, {
          where: { id: item.producto_id, restaurante_id },
          relations: ['categoria', 'porciones', 'adiciones'],
        });

        if (
          !producto ||
          !producto.disponible ||
          producto.estado !== EstadoProducto.ACTIVO ||
          producto.categoria?.estado !== EstadoCategoria.ACTIVA
        ) {
          throw new BadRequestException('Producto no disponible o no encontrado');
        }

        const tienePorciones =
          Array.isArray(producto.porciones) && producto.porciones.length > 0;
        let precioUnitarioBase = 0;
        let porcionId: string | null = null;

        if (tienePorciones) {
          if (!item.producto_porcion_id) {
            throw new BadRequestException(
              `El producto ${producto.nombre} requiere seleccionar una porción`,
            );
          }
          const porcion = producto.porciones.find(
            (p) => p.id === item.producto_porcion_id,
          );
          if (!porcion) {
            throw new BadRequestException(
              `La porción seleccionada no es válida para ${producto.nombre}`,
            );
          }
          precioUnitarioBase = Number(porcion.precio);
          porcionId = porcion.id;
        } else {
          if (item.producto_porcion_id) {
            throw new BadRequestException(
              `El producto ${producto.nombre} no maneja porciones`,
            );
          }
          if (producto.precio === null || producto.precio === undefined) {
            throw new BadRequestException(
              `El producto ${producto.nombre} no tiene precio configurado`,
            );
          }
          precioUnitarioBase = Number(producto.precio);
        }

        // Adiciones verificadas contra la BD del producto
        let precioAdicionesUnitario = 0;
        const adicionesSnapshot: any[] = [];

        if (
          item.adiciones_seleccionadas &&
          Array.isArray(item.adiciones_seleccionadas)
        ) {
          for (const adDto of item.adiciones_seleccionadas) {
            const adicionReal = adDto.id
              ? producto.adiciones?.find((a) => a.id === adDto.id)
              : producto.adiciones?.find(
                  (a) =>
                    a.nombre.toLowerCase() ===
                    String(adDto.nombre || '').trim().toLowerCase(),
                );

            const precioAdicion = adicionReal
              ? Number(adicionReal.precio)
              : Number(adDto.precio) || 0;
            const nombreAdicion = adicionReal ? adicionReal.nombre : adDto.nombre;

            precioAdicionesUnitario += precioAdicion;
            adicionesSnapshot.push({
              id: adicionReal?.id || adDto.id || null,
              nombre: nombreAdicion,
              precio: precioAdicion,
            });
          }
        }

        const precioUnitarioFinal = precioUnitarioBase + precioAdicionesUnitario;
        const precioTotalItem = precioUnitarioFinal * cantidad;
        subtotal += precioTotalItem;

        itemsCalculados.push({
          producto_id: producto.id,
          producto_porcion_id: porcionId,
          cantidad,
          precio_unitario: precioUnitarioFinal,
          adiciones_seleccionadas:
            adicionesSnapshot.length > 0 ? adicionesSnapshot : null,
        });
      }

      const total = subtotal + tarifa_domicilio;
      const numero_pedido = Math.floor(100000 + Math.random() * 900000);

      const nuevoPedido = queryRunner.manager.create(Pedido, {
        restaurante_id,
        cliente_id: clienteFinalId,
        numero_pedido,
        direccion: dto.entrega?.direccion || 'Dirección no especificada',
        zona_domicilio_id: zonaDomicilioId,
        referencia: dto.entrega?.referencia,
        instrucciones: dto.entrega?.instrucciones,
        metodo_pago: dto.pago?.metodo || TipoPagoQR.EFECTIVO,
        subtotal,
        tarifa_domicilio,
        total,
        estado: EstadoPedido.PENDIENTE,
      });

      const pedidoGuardado = await queryRunner.manager.save(nuevoPedido);

      // Registrar estado inicial en historial_estado_pedido
      const historialInicial = queryRunner.manager.create(HistorialEstadoPedido, {
        pedido_id: pedidoGuardado.id,
        estado_anterior: null,
        estado_nuevo: EstadoPedido.PENDIENTE,
        razon_cambio: 'Creación de pedido',
        admin_id: null,
      } as any);
      await queryRunner.manager.save(historialInicial);

      for (const itemCalc of itemsCalculados) {
        const nuevoDetalle = queryRunner.manager.create(DetallePedido, {
          pedido_id: pedidoGuardado.id,
          producto_id: itemCalc.producto_id,
          producto_porcion_id: itemCalc.producto_porcion_id,
          cantidad: itemCalc.cantidad,
          precio_unitario_en_momento: itemCalc.precio_unitario,
          adiciones_seleccionadas: itemCalc.adiciones_seleccionadas,
        } as any);
        await queryRunner.manager.save(nuevoDetalle);
      }

      // Generar PagoQR dentro de la misma transacción
      let pagoQR = null;
      const metodoPago = dto.pago?.metodo;
      if (metodoPago === TipoPagoQR.NEQUI || metodoPago === TipoPagoQR.BRE_B) {
        if (metodoPago === TipoPagoQR.NEQUI) {
          pagoQR = await this.pagoQRService.generarQRNequi(
            restaurante_id,
            pedidoGuardado,
            ip,
            userAgent,
            queryRunner.manager,
          );
        } else {
          pagoQR = await this.pagoQRService.generarQRBreB(
            restaurante_id,
            pedidoGuardado,
            ip,
            userAgent,
            queryRunner.manager,
          );
        }
      }

      await queryRunner.commitTransaction();

      const pedidoConDetalles = await this.obtenerPorId(
        pedidoGuardado.id,
        restaurante_id,
      );

      return {
        exito: true,
        pedido: pedidoConDetalles,
        pago_qr: pagoQR,
      };
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }
}