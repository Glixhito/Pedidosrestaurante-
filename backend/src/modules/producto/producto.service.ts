import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not } from 'typeorm';
import { Producto, EstadoProducto } from './entities/producto.entity';
import { ProductoPorcion } from './entities/producto-porcion.entity';
import { ProductoAdicion } from './entities/producto-adicion.entity';
import { Categoria, EstadoCategoria } from '../categoria/entities/categoria.entity';
import { CreateProductoDto } from './dto/create-producto.dto';
import { UpdateProductoDto } from './dto/update-producto.dto';
import { ProductoGateway } from './producto.gateway';

@Injectable()
export class ProductoService {
  constructor(
    @InjectRepository(Producto)
    private readonly productoRepository: Repository<Producto>,
    @InjectRepository(ProductoPorcion)
    private readonly porcionRepository: Repository<ProductoPorcion>,
    @InjectRepository(ProductoAdicion)
    private readonly adicionRepository: Repository<ProductoAdicion>,
    private readonly productoGateway: ProductoGateway,
  ) {}

  private async validarCategoriaActiva(
    categoria_id: string,
    restaurante_id: string,
  ): Promise<void> {
    const categoria = await this.productoRepository.manager
      .getRepository(Categoria)
      .findOne({
        where: { id: categoria_id, restaurante_id },
      });

    if (!categoria) {
      throw new BadRequestException('La categoría no pertenece a este restaurante');
    }

    if (categoria.estado !== EstadoCategoria.ACTIVA) {
      throw new BadRequestException(
        `No se puede asignar un producto activo a una categoría en estado ${categoria.estado}`,
      );
    }
  }

  private validarExclusividadPorciones(
    precio: number | null | undefined,
    tienePorciones: boolean,
  ): void {
    const tienePrecioBase = precio !== null && precio !== undefined && Number(precio) >= 0;

    if (tienePorciones && tienePrecioBase) {
      throw new BadRequestException(
        'Un producto con porciones no debe tener precio base; deje precio en null',
      );
    }

    if (!tienePorciones && !tienePrecioBase) {
      throw new BadRequestException(
        'El producto debe tener un precio base o al menos una porción definida',
      );
    }
  }

  async crear(
    restaurante_id: string,
    dto: CreateProductoDto,
  ): Promise<Producto> {
    const existe = await this.productoRepository.findOne({
      where: {
        restaurante_id,
        nombre: dto.nombre,
        estado: Not(EstadoProducto.RETIRADO),
      },
    });

    if (existe) {
      throw new BadRequestException('Ya existe un producto con este nombre');
    }

    const rawDto = dto as any;

    let arrPorciones = rawDto.porciones || rawDto.gramajes || [];
    if (typeof arrPorciones === 'string') {
      try { arrPorciones = JSON.parse(arrPorciones); } catch { arrPorciones = []; }
    }
    const porcionesValidas = Array.isArray(arrPorciones)
      ? arrPorciones.filter((p: any) => Number(p.gramos) > 0)
      : [];

    let arrAdiciones = rawDto.adiciones || rawDto.toppings || rawDto.extras || [];
    if (typeof arrAdiciones === 'string') {
      try { arrAdiciones = JSON.parse(arrAdiciones); } catch { arrAdiciones = []; }
    }

    const { porciones, adiciones, toppings, gramajes, extras, ...restoDto } = rawDto;

    await this.validarCategoriaActiva(restoDto.categoria_id, restaurante_id);
    this.validarExclusividadPorciones(restoDto.precio, porcionesValidas.length > 0);

    const producto = this.productoRepository.create({
      ...restoDto,
      precio: porcionesValidas.length > 0 ? null : Number(restoDto.precio),
      restaurante_id,
      disponible: true,
      estado: EstadoProducto.ACTIVO,
    });

    const productoGuardado: any = await this.productoRepository.save(producto);
    const productoId = productoGuardado.id;

    if (porcionesValidas.length > 0) {
      for (const pDto of porcionesValidas) {
        const nuevaPorcion = this.porcionRepository.create({
          producto: { id: productoId },
          producto_id: productoId,
          productoId: productoId,
          gramos: Number(pDto.gramos),
          precio: Number(pDto.precio) || 0,
        } as any);
        await this.porcionRepository.save(nuevaPorcion);
      }
    }

    if (Array.isArray(arrAdiciones) && arrAdiciones.length > 0) {
      for (const aDto of arrAdiciones) {
        if (!aDto.nombre) continue;
        const nuevaAdicion = this.adicionRepository.create({
          producto: { id: productoId },
          producto_id: productoId,
          productoId: productoId,
          nombre: String(aDto.nombre).trim(),
          precio: Number(aDto.precio) || 0,
        } as any);
        await this.adicionRepository.save(nuevaAdicion);
      }
    }

    this.productoGateway.notificarCambioMenu();
    return await this.obtenerPorId(productoId, restaurante_id);
  }

  async obtenerPorRestaurante(
    restaurante_id: string,
    soloActivos: boolean = true,
  ): Promise<Producto[]> {
    const query = this.productoRepository
      .createQueryBuilder('p')
      .innerJoinAndSelect('p.categoria', 'categoria')
      .leftJoinAndSelect('p.porciones', 'porciones')
      .leftJoinAndSelect('p.adiciones', 'adiciones')
      .where('p.restaurante_id = :restaurante_id', { restaurante_id })
      .andWhere('p.estado != :retirado', { retirado: EstadoProducto.RETIRADO });

    if (soloActivos) {
      query
        .andWhere('p.disponible = true')
        .andWhere('p.estado = :estado', { estado: EstadoProducto.ACTIVO })
        .andWhere('categoria.estado = :catActiva', {
          catActiva: EstadoCategoria.ACTIVA,
        });
    }

    return await query.orderBy('p.nombre', 'ASC').getMany();
  }

  async obtenerPorCategoria(
    categoria_id: string,
    restaurante_id: string,
  ): Promise<Producto[]> {
    return await this.productoRepository
      .createQueryBuilder('p')
      .innerJoinAndSelect('p.categoria', 'categoria')
      .leftJoinAndSelect('p.porciones', 'porciones')
      .leftJoinAndSelect('p.adiciones', 'adiciones')
      .where('p.categoria_id = :categoria_id', { categoria_id })
      .andWhere('p.restaurante_id = :restaurante_id', { restaurante_id })
      .andWhere('p.disponible = true')
      .andWhere('p.estado = :estado', { estado: EstadoProducto.ACTIVO })
      .andWhere('categoria.estado = :catActiva', {
        catActiva: EstadoCategoria.ACTIVA,
      })
      .orderBy('p.nombre', 'ASC')
      .getMany();
  }

  async obtenerPorId(
    id: string,
    restaurante_id: string,
  ): Promise<Producto> {
    const producto = await this.productoRepository.findOne({
      where: {
        id,
        restaurante_id,
        estado: Not(EstadoProducto.RETIRADO),
      },
      relations: ['categoria', 'porciones', 'adiciones'],
    });

    if (!producto) {
      throw new NotFoundException('Producto no encontrado');
    }

    return producto;
  }

  async actualizar(
    id: string,
    restaurante_id: string,
    dto: UpdateProductoDto,
  ): Promise<Producto> {
    const productoActual = await this.obtenerPorId(id, restaurante_id);
    const rawDto = dto as any;

    let arrPorciones = rawDto.porciones || rawDto.gramajes;
    if (typeof arrPorciones === 'string') {
      try { arrPorciones = JSON.parse(arrPorciones); } catch { arrPorciones = undefined; }
    }

    let arrAdiciones = rawDto.adiciones || rawDto.toppings || rawDto.extras;
    if (typeof arrAdiciones === 'string') {
      try { arrAdiciones = JSON.parse(arrAdiciones); } catch { arrAdiciones = undefined; }
    }

    const { porciones, adiciones, toppings, gramajes, extras, ...restoDto } = rawDto;

    const estadoFinal: EstadoProducto = restoDto.estado ?? productoActual.estado;
    const categoriaFinal: string = restoDto.categoria_id ?? productoActual.categoria_id;

    if (estadoFinal === EstadoProducto.ACTIVO) {
      await this.validarCategoriaActiva(categoriaFinal, restaurante_id);
    } else {
      restoDto.disponible = false;
    }

    if (arrPorciones && Array.isArray(arrPorciones)) {
      const porcionesValidas = arrPorciones.filter((p: any) => Number(p.gramos) > 0);
      const precioFinal = restoDto.precio !== undefined ? restoDto.precio : productoActual.precio;
      this.validarExclusividadPorciones(precioFinal, porcionesValidas.length > 0);

      const porcionesActuales = await this.porcionRepository.find({
        where: { producto: { id } } as any,
      });
      const idsEnDto = porcionesValidas.filter((p: any) => p.id).map((p: any) => p.id);

      for (const pDto of porcionesValidas) {
        if (pDto.id) {
          await this.porcionRepository.update(pDto.id, {
            gramos: Number(pDto.gramos),
            precio: Number(pDto.precio) || 0,
          });
        } else {
          const nuevaPorcion = this.porcionRepository.create({
            producto: { id },
            producto_id: id,
            productoId: id,
            gramos: Number(pDto.gramos),
            precio: Number(pDto.precio) || 0,
          } as any);
          await this.porcionRepository.save(nuevaPorcion);
        }
      }

      for (const porcionActual of porcionesActuales) {
        if (!idsEnDto.includes(porcionActual.id)) {
          try { await this.porcionRepository.delete(porcionActual.id); } catch {}
        }
      }
    } else if (restoDto.precio !== undefined) {
      const tienePorcionesActuales = (productoActual.porciones?.length || 0) > 0;
      this.validarExclusividadPorciones(restoDto.precio, tienePorcionesActuales);
    }

    if (arrAdiciones && Array.isArray(arrAdiciones)) {
      const adicionesActuales = await this.adicionRepository.find({
        where: { producto: { id } } as any,
      });
      const idsAdicionesEnDto = arrAdiciones.filter((a: any) => a.id).map((a: any) => a.id);

      for (const aDto of arrAdiciones) {
        if (!aDto.nombre) continue;
        if (aDto.id) {
          await this.adicionRepository.update(aDto.id, {
            nombre: String(aDto.nombre).trim(),
            precio: Number(aDto.precio) || 0,
          });
        } else {
          const nuevaAdicion = this.adicionRepository.create({
            producto: { id },
            producto_id: id,
            productoId: id,
            nombre: String(aDto.nombre).trim(),
            precio: Number(aDto.precio) || 0,
          } as any);
          await this.adicionRepository.save(nuevaAdicion);
        }
      }

      for (const adicionActual of adicionesActuales) {
        if (!idsAdicionesEnDto.includes(adicionActual.id)) {
          try { await this.adicionRepository.delete(adicionActual.id); } catch {}
        }
      }
    }

    if (Object.keys(restoDto).length > 0) {
      await this.productoRepository.update(id, restoDto);
    }

    this.productoGateway.notificarCambioMenu();
    return await this.obtenerPorId(id, restaurante_id);
  }

  async toggleDisponibilidad(
    id: string,
    restaurante_id: string,
  ): Promise<Producto> {
    const producto = await this.obtenerPorId(id, restaurante_id);
    if (producto.estado !== EstadoProducto.ACTIVO) {
      throw new BadRequestException(
        'Solo se puede cambiar la disponibilidad diaria de productos en estado ACTIVO',
      );
    }
    if (!producto.disponible) {
      await this.validarCategoriaActiva(producto.categoria_id, restaurante_id);
    }
    producto.disponible = !producto.disponible;
    const actualizado = await this.productoRepository.save(producto);
    this.productoGateway.notificarCambioMenu();
    return actualizado;
  }

  async retirar(id: string, restaurante_id: string): Promise<Producto> {
    const producto = await this.obtenerPorId(id, restaurante_id);
    producto.estado = EstadoProducto.RETIRADO;
    producto.disponible = false;
    const retirado = await this.productoRepository.save(producto);
    this.productoGateway.notificarCambioMenu();
    return retirado;
  }

  async verificarDisponibilidad(productIds: string[]): Promise<string[]> {
    const productos = await this.productoRepository
      .createQueryBuilder('p')
      .innerJoin('p.categoria', 'categoria')
      .whereInIds(productIds)
      .andWhere(
        '(p.disponible = false OR p.estado != :prodActivo OR categoria.estado != :catActiva)',
        {
          prodActivo: EstadoProducto.ACTIVO,
          catActiva: EstadoCategoria.ACTIVA,
        },
      )
      .select(['p.id', 'p.nombre'])
      .getMany();
    return productos.map((p) => p.id);
  }
}